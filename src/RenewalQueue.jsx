/* Etsy listings that have come off the shop, and the ones about to: one at a
   time, with what each has done — how long it's been up, what it has sold
   over its life and lately, how many people favourited it — and a suggestion,
   so renewing is a decision rather than a reflex. Three stages:
   1. Manav decides (renew it as it is in one press, give it to the team with
      what to fix first and where it should sell, or don't renew);
   2. the team works down what he gave them as numbered steps (check or make
      its stock card, type its size, add photos) and sends each card back;
   3. Manav checks what they did and makes it live himself.
   The team never renews. Skip is remembered, so a piece passed over once
   doesn't keep coming back.
   What each listing cost comes from Etsy's payment ledger: its listing and
   renewal fees, the fees on its sales, what the sales came to, and so what
   each four months on the shop has been worth. Pieces like it that sold —
   same stone and shape, near its price — say whether a listing that hasn't
   sold yet is still worth a term. */
import { useEffect, useMemo, useRef, useState } from "react";
import { C, FI, mob } from "./lmTheme.js";
import { loadK, loadKFresh, upsertItemK, deleteItemK, DEMO_MODE } from "./utils.js";
import { uploadToStorage } from "./storageUtils.js";
import { CHANNELS } from "./listingChannels.js";

export const RENEWALS_KEY = "ng-etsy-renewals-v1";   // [{ id: Etsy listing id, decision: "skip" | "renewed", at, by, title, note? }]
/* Manav's plan for a piece, made in Review one by one: worth renewing or not, a
   new price, reshoot it in sunlight, link it to its stock card, and a note.
   Madiha sees it on the piece's card; Renew opens the steps at the new price.
   "Not worth it" also files a skip, with the note, so it leaves the queue. */
export const PLANS_KEY = "ng-etsy-renew-plan-v1";    // [{ id, verdict: "renew" | "skip" | "later", price, reshoot, shootPhoto, shootVideo, link, dims, note, by, at, title, until? }]
/* "Later": put out of Manav's review for LATER_DAYS, then back in it as not
   reviewed. Madiha's list leaves it alone (it isn't a renew). */
const LATER_DAYS = 10;
const resting = p => p?.verdict === "later" && Date.parse(p.until || "") > Date.now();
const reviewed = p => !!p && (p.verdict !== "later" || resting(p));
/* What the team works on: only what Manav said to renew. A "don't renew" is
   a skip and nothing more; its note stays with it under Done. */
const remark = p => p?.verdict === "renew";
// Off Manav's list for now: with the team, or put off. Anything else still needs his call.
const waiting = p => remark(p) || resting(p);
// The team has finished its part: back with Manav, to check and make live.
const handedBack = p => remark(p) && !!p.ready;
/* Has something for the team: a step to do, or a comment to act on. A plan
   with none (only a new price, or more places to sell it) skips the team. */
const teamWork = p => !!(p?.link || p?.dims || p?.reshoot || String(p?.note || "").trim());
// Where Manav wants it on sale: Etsy alone unless he chose more.
const channelsOf = p => { const c = (Array.isArray(p?.channels) ? p.channels : []).filter(k => k !== "etsy_ee"); return c.length ? c : ["etsy"]; };
const channelName = k => CHANNELS.find(c => c.key === k)?.label || k;
// A stock card's count in pieces, whichever of its two measures holds it.
const PCS = ["pcs", "pc", "piece", "pieces"];
const cardPcs = c => !c ? 0 : PCS.includes(String(c.unit || "").toLowerCase()) ? +c.qty || 0 : PCS.includes(String(c.unit2 || "").toLowerCase()) ? +c.qty2 || 0 : 0;
/* The team's steps on one plan, in order, and whether each is done. A stock
   card that was already linked still has to be looked at: Manav ticked it. */
const teamSteps = (plan, card) => {
  const wantPhotos = !!plan.reshoot && plan.shootPhoto !== false, wantVideo = !!plan.reshoot && plan.shootVideo !== false;
  return [
    plan.link && { key: "link", title: card ? "Find the piece and check its stock card" : "Find the piece and pick its stock card", done: !!card && plan.stockOk === card.id,
      said: card ? [card.sku || card.material, card.location && `📍 ${card.location}`, cardPcs(card) > 0 && `${cardPcs(card)} pcs`].filter(Boolean).join(" · ") : "" },
    plan.dims && { key: "dims", title: "Measure it and type the size", done: !!plan.dimsSet, said: plan.dimsSet || "" },
    plan.reshoot && { key: "shoot", title: `Take new ${shootWhat(plan)} in sunlight`, done: (!wantPhotos || plan.newPhotos > 0) && (!wantVideo || !!plan.newVideo),
      said: [plan.newPhotos && `${plan.newPhotos} photo${plan.newPhotos > 1 ? "s" : ""}`, plan.newVideo && "video"].filter(Boolean).join(" + ") },
  ].filter(Boolean);
};
/* The queue carries Etsy's small thumbnail; the review shows the photo at full
   quality, the file exactly as it was uploaded to Etsy. */
const bigImg = u => String(u || "").replace(/\/il_(?:\d+x\d+|\d+xN)\./, "/il_fullxfull.");
// IndexedDB keys (see store below); the -v1 names were localStorage, and are cleared.
const QUEUE_CACHE = "queue", STATS_CACHE = "stats", LEDGER_CACHE = "ledger-v2", BRIEFS_CACHE = "briefs";
const OLD_LS_KEYS = ["ng-renew-queue-v1", "ng-renew-stats-v1", "ng-renew-ledger-v1"];
const RATES_KEY = "ng-fin-rates-v1";   // INR per unit of each currency, kept by Finance
/* The ledger is read in 30-day windows counted from this date (the same count
   as /api/etsy renewal_ledger), so a past window never changes and is kept.
   Three years back covers most of the queue; an older listing's costs are
   the part since then, and say so. */
const EPOCH = 1577836800, WIN = 30 * 86400, MAX_WINDOWS = 36;
const winOf = sec => Math.floor((sec - EPOCH) / WIN);
const QUEUE_FRESH_MS = 30 * 60 * 1000;
// An expired listing can't sell, so what it sold is final; one still on sale can.
const STATS_TTL = { expired: 7 * 86400000, active: 12 * 3600000 };
const RENEW_USD = 0.2;
const DAY = 86400000;
const BATCH = 20;
const PAGE = 30;
const serif = "'Cormorant Garamond',Georgia,serif";

/* The queue's caches — the listings, their sales, three years of ledger —
   run to several hundred KB, so they live in IndexedDB. In localStorage they
   would crowd out the app's own data snapshot, which is dropped when the quota
   runs out, and every screen would lose its fast start. A browser that won't
   open IndexedDB (some private windows) just reads Etsy again. */
const store = (() => {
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
const inr = v => `₹${Math.round(+v || 0).toLocaleString("en-IN")}`;
// Short rupees for a stat box: ₹840, ₹4.5k, ₹19k, ₹1.2L.
const inrK = v => {
  const a = Math.abs(+v || 0);
  const t = a >= 1e5 ? `${(a / 1e5).toFixed(a >= 1e6 ? 0 : 1)}L` : a >= 1e4 ? `${Math.round(a / 1e3)}k` : a >= 1e3 ? `${(a / 1e3).toFixed(1)}k` : `${Math.round(a)}`;
  return `${v < 0 ? "−" : ""}₹${t}`;
};
const usd = (v, rate) => rate ? `$${Math.round(v / rate).toLocaleString("en-US")}` : "";
const monthOf = sec => new Date(sec * 1000).toLocaleDateString("en-GB", { month: "short", year: "numeric" });
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const span = ms => {
  const d = Math.abs(ms) / DAY;
  if (d < 1) return "today";
  if (d < 2) return "1 day";
  if (d < 45) return `${Math.round(d)} days`;
  if (d < 365) return `${Math.round(d / 30.4)} months`;
  const y = Math.floor(d / 365), m = Math.round((d - y * 365) / 30.4);
  return `${y} yr${m ? ` ${m} mo` : ""}`;
};
const ago = ms => Math.abs(ms) < DAY ? "today" : `${span(ms)} ago`;
const when = ts => ts ? new Date(ts * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";
const customOrder = t => /^(custom (order|listing)|reserved\b|made for\b)/i.test(String(t || "").trim());

/* The ledger windows read so far, filed for looking up one listing: its own
   fees by listing id, sale fees by transaction and by order, its sales lines. */
function ledgerIndex(windows) {
  const fees = new Map(), tx = new Map(), rc = new Map(), sales = new Map();
  let fee = 0, feeAt = 0;
  for (const w of Object.values(windows || {})) {
    if (!w || w.error) continue;
    for (const [id, list] of Object.entries(w.fees || {})) {
      fees.set(id, [...(fees.get(id) || []), ...list]);
      // The fee a listing pays now, for "per term": the latest listing or renewal fee.
      for (const [ts, k, v] of list) if ("lx".includes(k) && ts > feeAt && v > 0) { fee = v; feeAt = ts; }
    }
    for (const [id, v] of Object.entries(w.tx || {})) tx.set(id, (tx.get(id) || 0) + v);
    for (const [id, row] of Object.entries(w.rc || {})) { const a = rc.get(id) || [0, 0, 0, 0]; row.forEach((v, i) => { a[i] += v; }); rc.set(id, a); }
    for (const line of w.sales || []) sales.set(line[1], [...(sales.get(line[1]) || []), line]);
  }
  return { fees, tx, rc, sales, fee: fee || 19 };
}

/* What a listing has cost and brought in since coverFrom: its listing and
   renewal fees, the fees on each sale (an order's own fees split by the item's
   share of it), what its sales came to after coupons and refunds, and what's
   left. Etsy Ads aren't here — they're bought for the shop, not a listing. A
   listing first listed before coverFrom shows the part since (covered: false). */
function economics(row, idx, coverFrom, nowS) {
  if (!idx || !coverFrom) return null;
  const fees = [...(idx.fees.get(row.id) || [])].sort((a, b) => a[0] - b[0]);
  const n = { l: 0, x: 0, s: 0, r: 0, p: 0 };
  let listing = 0;
  for (const [, k, v] of fees) { if (k in n) n[k]++; listing += v; }
  const parts = { transaction: 0, processing: 0, shipping: 0, offsite: 0, other: 0 };
  let revenue = 0, units = 0;
  for (const [rid, , tid, rev, q, , share] of idx.sales.get(row.id) || []) {
    revenue += rev;
    if (rev > 0) units += q;
    parts.transaction += idx.tx.get(tid) || 0;
    const o = idx.rc.get(rid);
    if (o) { parts.processing += o[0] * share; parts.shipping += o[1] * share; parts.offsite += o[2] * share; parts.other += o[3] * share; }
  }
  const onSales = Object.values(parts).reduce((a, b) => a + b, 0);
  const spent = listing + onSales, net = revenue - spent;
  // Each listing or renewal fee buys up to four months on the shop, until the next one.
  const terms = fees.filter(f => "lxsr".includes(f[1])).map(f => f[0]);
  const stop = row.state === "expired" ? Math.min(row.ends || nowS, nowS) : nowS;
  let live = 0;
  terms.forEach((ts, i) => { live += Math.max(0, Math.min(terms[i + 1] ?? Infinity, ts + 120 * 86400, stop) - ts); });
  return {
    covered: (row.first || 0) >= coverFrom - 86400, since: coverFrom,
    n, renewals: n.x + n.s + n.r, terms: terms.length, listing, parts, onSales, spent, revenue, units, net,
    perTerm: terms.length ? net / terms.length : null,
    liveDays: live / 86400, spanDays: Math.max(0, nowS - Math.max(row.first || coverFrom, coverFrom)) / 86400,
  };
}

/* The term each listing sold in: how many terms (listing and renewal fees)
   it had paid for by its first sale. Only for a listing the ledger saw being
   listed; one listed before its reach would count short. An unsold one is
   kept too, with what it paid for without a sale; that is what the odds
   below are made of. A renewal Etsy makes after a sale (s) isn't a term
   bought to find a buyer, so it isn't counted. */
const TERM_S = 120 * 86400;
function termHistory(idx) {
  const out = new Map();
  for (const [id, list] of idx.fees) {
    if (!list.some(f => f[1] === "l")) continue;
    const starts = list.filter(f => "lxr".includes(f[1])).map(f => f[0]).sort((a, b) => a - b);
    const sale = (idx.sales.get(id) || []).filter(x => x[3] > 0).reduce((m, x) => Math.min(m, x[5]), Infinity);
    const soldIn = sale < Infinity ? starts.filter(ts => ts <= sale).length : 0;
    if (sale < Infinity && !soldIn) continue;   // sold before its first fee in reach: its start is out of it
    out.set(id, { starts, soldIn });
  }
  return out;
}
/* Of the listings renewed after t terms without a sale, how many sold in that
   next term. One still running and unsold isn't counted either way. The last
   bucket (4) takes every renewal after four or more unsold terms. */
function renewOdds(hist, nowS) {
  const odds = [1, 2, 3, 4].map(t => ({ t, tried: 0, sold: 0 }));
  for (const h of hist.values()) {
    for (let t = 1; t < h.starts.length; t++) {
      if (h.soldIn && h.soldIn <= t) break;
      const o = odds[Math.min(t, 4) - 1];
      if (h.soldIn === t + 1) { o.tried++; o.sold++; break; }
      if ((h.starts[t + 1] ?? h.starts[t] + TERM_S) <= nowS) o.tried++;
    }
  }
  return odds;
}
// How many of the pieces that sold did so in their 1st, 2nd, 3rd, or a later term.
const soldInCounts = hist => { const n = [0, 0, 0, 0]; for (const h of hist.values()) if (h.soldIn) n[Math.min(h.soldIn, 4) - 1]++; return n; };
const ord = n => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th"}`;
const pct = (a, b) => b ? `${Math.round(100 * a / b)}%` : "—";
const oddsSaid = o => `${pct(o.sold, o.tried)} of pieces renewed after ${o.t}${o.t === 4 ? "+" : ""} unsold term${o.t === 1 ? "" : "s"} sold in the next`;

/* Stone and shape, for "similar pieces that sold". The ERP's own material and
   shape when it has them; otherwise the title, which in this shop reads
   "[size] Stone Shape - description": the first part that isn't only a size,
   its shape word, and what's left once that and the filler words are out as
   the stone — matched to a stone the stock and listings already name when one
   fits ("Green Apophyllite with Stilbite" → apophyllite). */
const TITLE_SHAPES = [
  [/\b(shiva ?)?lingams?\b|\bshivalingams?\b/i, "Lingam"], [/\bmerkabas?( stars?)?\b/i, "Merkaba"], [/\bpendulums?\b/i, "Pendulum"],
  [/\b(mini )?hearts?\b/i, "Heart"], [/\bspheres?\b|\borbs?\b/i, "Sphere"], [/\bpalm ?stones?\b|\bworry stones?\b/i, "Palmstone"],
  [/\beggs?\b/i, "Egg"], [/\bskulls?\b/i, "Skull"], [/\bpyramids?\b/i, "Pyramid"], [/\bwands?\b/i, "Wand"], [/\bbowls?\b/i, "Bowl"],
  [/\btowers?\b|\bpoints?\b|\bobelisks?\b|\bgenerators?\b/i, "Tower"], [/\bbracelets?\b/i, "Bracelet"], [/\bpendants?\b|\bnecklaces?\b/i, "Pendant"],
  [/\bmalas?\b/i, "Mala"], [/\bcabochons?\b/i, "Cabochon"], [/\bslabs?\b|\bslices?\b/i, "Slab"], [/\bgeodes?\b/i, "Geode"], [/\bclusters?\b/i, "Cluster"],
  [/\bspecimens?\b/i, "Specimen"], [/\btumbled?\b|\btumbles\b/i, "Tumbled"], [/\bfree ?forms?\b/i, "Freeform"], [/\bsets?\b|\bkits?\b/i, "Set"],
  [/\bchips\b/i, "Chips"], [/\bbeads?\b/i, "Beads"],
  [/\bcarvings?\b|\bfigurines?\b|\b(ganesha|buddha|idol|deity|angel|dragon|owl|elephant)s?\b/i, "Carving"], [/\brough\b|\braw\b/i, "Rough"],
];
const ERP_SHAPE = { Point: "Tower", Chips: "Tumbled" };   // the ERP's word → the title's
const FILLER = /\b(natural|genuine|polished|raw|rough|a{2,3}|grade|top|quality|mini|small|large|big|huge|xl|hand|carved|handmade|crystals?|stones?|gemstones?|healing|reiki|meditation|premium|rare|unique|ooak|bulk|massive|the|and|for|in|with|pieces?|pcs|lot|of)\b/gi;
const SIZES = /\b\d+(\.\d+)?\s*([-–x]|to)?\s*\d*(\.\d+)?\s*(g|gm|gms|grams?|kg|mm|cm|inch(es)?|in|ct|carats?)\b|#\d+/gi;
function pieceOf(title, erp, vocab) {
  let stone = String(erp?.material || "").trim(), shape = "";
  const es = String(erp?.shape || "");
  if (es && !/^(other|mineral)$/i.test(es)) shape = ERP_SHAPE[es] || es.replace(/\s*-.*$/, "");   // "Bowl - 3 inch" → Bowl
  const main = unescape(title).split(/\s+[-–—|:]\s*|[-–—]\s+|[|:(,]/).map(p => p.replace(SIZES, " ").trim()).find(p => /[a-z]{3}/i.test(p)) || "";
  if (!shape) shape = (TITLE_SHAPES.find(([re]) => re.test(main)) || [])[1] || "";
  if (!stone) {
    let rest = main;
    for (const [re] of TITLE_SHAPES) rest = rest.replace(new RegExp(re.source, "gi"), " ");
    rest = rest.replace(FILLER, " ").replace(/[^a-z' ]/gi, " ").replace(/\s+/g, " ").trim().toLowerCase();
    stone = vocab.find(v => ` ${rest} `.includes(` ${v} `)) || rest;
  }
  return { stone: stone.toLowerCase(), shape };
}
const sameStone = (a, b) => !!a && !!b && (a === b || ` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `));
const titleCase = t => String(t).replace(/\b[a-z]/g, c => c.toUpperCase());
const shapes = (sh, n = 2) => n === 1 || /(tumbled|rough|s)$/i.test(sh) ? sh.toLowerCase() : `${sh.toLowerCase()}s`;
// Etsy hands titles back HTML-escaped ("Tiger&#39;s Eye").
const unescape = t => String(t || "").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

/* What sold in the last year that is like this listing: the same stone and
   shape within 40% of its price; else the same stone and shape at any price;
   else the stone in any shape. Units, what buyers paid on average, the latest
   sale, and the three latest of those listings to look at. */
function similarFor(row, mine, sold) {
  if (!mine?.stone) return null;
  const others = sold.filter(x => x.lid !== row.id && sameStone(x.stone, mine.stone));
  const shaped = mine.shape ? others.filter(x => x.shape === mine.shape) : [];
  const band = row.price > 0 ? shaped.filter(x => x.unit >= row.price * 0.6 && x.unit <= row.price * 1.4) : [];
  const [tier, set] = band.length ? ["band", band] : shaped.length ? ["shape", shaped] : others.length ? ["stone", others] : ["none", []];
  const units = set.reduce((n, x) => n + x.qty, 0);
  const recent = [...set].sort((a, b) => b.ts - a.ts);
  const items = [];
  for (const x of recent) { if (!items.some(i => i.lid === x.lid)) items.push(x); if (items.length === 3) break; }
  const label = tier === "stone" ? `${titleCase(mine.stone)} ${units === 1 ? "piece" : "pieces"} (any shape)`
    : `${titleCase(mine.stone)} ${shapes(mine.shape, units)}${tier === "band" ? ` at ${inrK(row.price * 0.6)}–${inrK(row.price * 1.4)}` : ""}`;
  return { ...mine, tier, label, units, avg: units ? set.reduce((n, x) => n + x.paid * x.qty, 0) / units : 0, last: recent[0]?.ts || 0, items,
    lids: [...new Set(set.map(x => x.lid))],
    shapeUnits: shaped.reduce((n, x) => n + x.qty, 0), stoneUnits: others.reduce((n, x) => n + x.qty, 0) };
}

/* A listing with no sale of its own leans on what its kind does: three or
   more of the same stone and shape sold in the year moves Maybe to Renew (and
   Skip to Maybe); nothing of the stone sold at all moves Maybe to Skip. A
   custom order or an empty stock card stays a Skip. */
function nudge(base, st, sim) {
  if (!sim || base.hard || !base.v || !st || st.error || st.units) return base;
  const what = sim.shapeUnits ? `${sim.shapeUnits} similar ${shapes(sim.shape, sim.shapeUnits)}` : `${sim.stoneUnits} ${titleCase(sim.stone)} ${sim.stoneUnits === 1 ? "piece" : "pieces"}`;
  const but = /\bbut\b/.test(base.why) ? "still," : "but";
  if (sim.shapeUnits >= 3 && base.v === "maybe") return { v: "renew", why: `${base.why} — ${but} ${what} sold this year` };
  if (sim.shapeUnits >= 3 && base.v === "skip") return { v: "maybe", why: `${base.why} — ${but} ${what} sold this year` };
  if (!sim.stoneUnits && base.v === "maybe") return { v: "skip", why: `${base.why}, and nothing like it sold this year` };
  if (sim.stoneUnits) return { ...base, why: `${base.why} · ${what} sold this year` };
  return base;
}

/* What renewing after as many unsold terms has done for the shop's other
   pieces. A fair chance of a sale, for a fee of a few rupees, leans to
   renewing; next to none leans to skipping. Only once there are 20 such
   renewals to go by, and never over a hard skip (a custom order, an empty card). */
function oddsNudge(base, st, o) {
  if (!o || o.tried < 20 || base.hard || !base.v || !st || st.error || st.units) return base;
  const r = o.sold / o.tried;
  if (r >= 0.12 && base.v === "maybe") return { v: "renew", why: `${base.why} — ${oddsSaid(o)}` };
  if (r >= 0.06 && base.v === "skip") return { v: "maybe", why: `${base.why} — ${oddsSaid(o)}` };
  if (r < 0.03 && base.v === "maybe") return { v: "skip", why: `${base.why} — only ${oddsSaid(o)}` };
  return base;
}

/* The stock card's count, by whichever measure it has. Nothing left on the
   card is the one thing that makes renewing pointless outright. */
const cardEmpty = card => card && !(+card.qty > 0) && !(+card.qty2 > 0);

/* Renew / maybe / skip, with the reason in words. Cheap either way — four
   more months is $0.20 — so the bar to renew is low; the clear skips are a
   piece with nothing left to sell, a one-off made for one buyer, terms paid
   for again and again without a sale, and a year on the shop without a single
   sale or much interest. What each term has earned after Etsy's fees is the
   clearest renew. */
function verdict(row, st, card, nowMs, e, fee) {
  if (customOrder(row.title)) return { v: "skip", hard: true, why: "A custom order — made for one buyer" };
  if (cardEmpty(card)) return { v: "skip", hard: true, why: `Its stock card (${card.sku || card.material || "linked"}) is empty` };
  if (!st) return { v: "", why: "Reading its sales…" };
  if (st.error) return { v: "", why: `Couldn't read its sales — ${st.error}` };
  // A year of terms (three fees) without a sale is a skip; two is a doubt.
  if (e && e.terms >= 2 && !e.units && !st.units) return e.terms >= 3 && row.favs < 10
    ? { v: "skip", why: `${e.terms} terms paid for (${inr(e.listing)}), never sold` }
    : { v: "maybe", why: `${row.favs >= 10 ? `${row.favs} favourites, but ` : ""}${e.terms} terms (${inr(e.listing)}) without a sale` };
  if (e && e.units && e.perTerm >= 20 * fee) return { v: "renew", why: `Each ${inr(fee)} term has brought back ${inr(e.perTerm)} after fees` };
  const ageDays = (nowMs - row.first * 1000) / DAY;
  if (st.u120 > 0) return { v: "renew", why: `Sold ${st.u120} in its last four months` };
  if (st.u365 > 0) return { v: "renew", why: `Sold ${st.u365} in the last year` };
  if (st.units >= 2) return { v: "renew", why: `Sold ${st.units} since it was first listed` };
  if (row.favs >= 10) return { v: "renew", why: `${row.favs} favourites — people keep saving it` };
  if (row.state === "active" && row.views >= 30 * Math.max(1, ageDays / 30.4)) return { v: "renew", why: `${row.views} views — it gets looked at` };
  if (st.units === 1) return { v: "maybe", why: `One sale, ${ago(nowMs - st.last * 1000)}` };
  if (ageDays >= 365 && row.favs < 3) return { v: "skip", why: `${span(ageDays * DAY)} on Etsy, never sold` };
  if (row.favs >= 3) return { v: "maybe", why: `${row.favs} favourites, no sale yet` };
  return { v: "maybe", why: `${span(ageDays * DAY)} up, no sale yet` };
}
const TONE = {
  renew: { label: "Renew", fg: "var(--c-green)", bg: "var(--c-greenBg)" },
  maybe: { label: "Maybe", fg: "var(--c-amber)", bg: "var(--c-amberBg)" },
  skip:  { label: "Skip",  fg: "var(--c-inkMid)", bg: "var(--c-card)" },
  "":    { label: "…",     fg: "var(--c-inkFaint)", bg: "var(--c-card)" },
};

export default function RenewalQueue({ listings = [], stock = [], getToken, onRenew, showToast, who = "", onCount, admin = false, onLinkStock, onSaveStock, onRenewed, onSold, onUnsold, onPublish, salePct = 25, storeFrom }) {
  const [ready, setReady] = useState(false);   // the caches are read back from IndexedDB
  const [queue, setQueue] = useState(null);     // { at, data }
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [stats, setStats] = useState({});   // id → { …, at }
  const [statsErr, setStatsErr] = useState("");
  const [ledger, setLedger] = useState({});   // window → { fees, tx, rc, sales, titles, ads, final, at }
  const [briefs, setBriefs] = useState({});   // listing id → { img, title, state } for the similar-sold pictures
  const [ledgerErr, setLedgerErr] = useState("");
  const [usdRate, setUsdRate] = useState(0);
  const [decisions, setDecisions] = useState([]);
  /* Three stages, a screen each. "decide" is Manav's: every listing, most
     worth doing first, each with renew / give to the team / don't renew.
     "todo" is the team's: only what he sent, as numbered steps, ending in
     "send to Manav". "check" is Manav's again: what the team finished, to
     look over and make live. "done" is the record. */
  const [mode, setModeRaw] = useState(admin ? "decide" : "todo");
  // Once someone picks a screen, the default further down leaves it alone.
  const pickedMode = useRef(false);
  const setMode = m => { pickedMode.current = true; setModeRaw(m); setShown(PAGE); setReview(null); };
  const [view, setView] = useState("expired");      // decide: expired | ending
  const [doneView, setDoneView] = useState("renewed");   // done: renewed | skipped
  const [sort, setSort] = useState("first");        // first | recent | best | price
  const [only, setOnly] = useState("all");          // decide: all | renew | maybe | skip
  const [renewing, setRenewing] = useState("");     // the listing a one-click renew is running on
  const [job, setJob] = useState("all");            // todo: all | shoot | dims | link (cards still needing that step)
  const [selling, setSelling] = useState("");       // the listing being marked sold on the store
  const [going, setGoing] = useState("");           // the listing going live on several places at once
  const [shown, setShown] = useState(PAGE);
  const [q, setQ] = useState("");                   // search: title, SKU, stock card or listing id
  const [opening, setOpening] = useState("");
  const [plans, setPlans] = useState([]);
  const [review, setReview] = useState(null);       // { list: the cards as they stood, i }
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  /* Presses wait their turn. One listing goes live at a time (Etsy, the store
     and eBay each take a few seconds); one pressed meanwhile is lined up and
     says so on its button, where the press used to be dropped without a word.
     A second press on a listing already in the line does nothing. Leaving
     the tab drops the ones that haven't started, and says how many. */
  const line = useRef(Promise.resolve()), inLine = useRef(new Set()), started = useRef(new Set());
  const [queued, setQueued] = useState([]);
  const inTurn = (id, fn) => {
    if (inLine.current.has(id)) return Promise.resolve(false);
    inLine.current.add(id);
    setQueued(q => [...q, id]);
    const run = line.current.then(async () => {
      if (!alive.current) return false;   // the tab was left before its turn
      started.current.add(id);
      setQueued(q => q.filter(x => x !== id));
      try { return await fn(); } finally { inLine.current.delete(id); started.current.delete(id); }
    });
    line.current = run.catch(() => {});
    return run;
  };
  useEffect(() => () => {
    const left = [...inLine.current].filter(id => !started.current.has(id)).length;
    if (left) showToast?.(`⚠ ${plural(left, "listing")} ${left === 1 ? "was" : "were"} still waiting to go live and ${left === 1 ? "was" : "were"} not listed. Press List it on ${left === 1 ? "it" : "them"} again.`, 12000);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const etsyFetch = async url => {
    const tok = getToken ? await getToken() : null;
    const r = await fetch(url, { headers: tok ? { "X-Etsy-Token": tok } : {}, cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.error || `Etsy didn't answer (${r.status})`);
    return d;
  };

  const loadQueue = async (force, cached = queue) => {
    if (!force && cached && Date.now() - cached.at < QUEUE_FRESH_MS) return;
    setLoading(true); setErr("");
    try {
      const d = await etsyFetch(`/api/etsy?action=renewal_queue&back=1500&_=${Date.now()}`);
      const next = { at: Date.now(), data: d };
      if (alive.current) setQueue(next);
      store.set(QUEUE_CACHE, next);
    } catch (e) { if (alive.current) setErr(e.message || "Couldn't reach Etsy"); }
    if (alive.current) setLoading(false);
  };
  useEffect(() => {
    try { OLD_LS_KEYS.forEach(k => localStorage.removeItem(k)); } catch {}
    Promise.all([QUEUE_CACHE, STATS_CACHE, LEDGER_CACHE, BRIEFS_CACHE].map(k => store.get(k))).then(([q, st, led, br]) => {
      if (!alive.current) return;
      if (q?.data) setQueue(q);
      if (st) setStats(st);
      if (led) setLedger(led);
      if (br) setBriefs(br);
      setReady(true);
      loadQueue(false, q?.data ? q : null);
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  /* Skips and plans are made on one device (Manav's phone) and worked on another
     (Madiha's desktop), so they're read from the server each time the tab
     opens — the device's own copy, shown first, can be hours behind. */
  const fresh2 = (k, set) => {
    let got = false;   // the server's answer wins, whichever comes back first
    loadK(k).then(v => { if (!got && alive.current && Array.isArray(v)) set(v); }).catch(() => {});
    loadKFresh(k).then(v => { if (alive.current && Array.isArray(v)) { got = true; set(v); } }).catch(() => {});
  };
  useEffect(() => { fresh2(RENEWALS_KEY, setDecisions); fresh2(PLANS_KEY, setPlans); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  /* Read again while the tab stays open: on Refresh, when the window is come
     back to, and every couple of minutes. A card Manav sends shows up on the
     team's screen without leaving the tab, and what they finish shows up on
     his. A read never lands on top of a save: one that began before a save is
     thrown away, and none starts while a save is running. */
  const readSeq = useRef(0), saves = useRef(0), lastRead = useRef(Date.now());
  const saving = async fn => { readSeq.current++; saves.current++; try { return await fn(); } finally { saves.current--; readSeq.current++; } };
  const reread = () => {
    if (saves.current > 0) return;
    const n = ++readSeq.current;
    lastRead.current = Date.now();
    const take = set => v => { if (alive.current && n === readSeq.current && Array.isArray(v)) set(v); };
    loadKFresh(RENEWALS_KEY).then(take(setDecisions)).catch(() => {});
    loadKFresh(PLANS_KEY).then(take(setPlans)).catch(() => {});
  };
  useEffect(() => {
    if (DEMO_MODE) return;   // nothing is saved in the demo, so a fresh read would undo what was just done on screen
    const seen = () => document.visibilityState === "visible";
    const back = () => { if (seen() && Date.now() - lastRead.current > 30000) reread(); };
    const t = setInterval(() => { if (seen() && Date.now() - lastRead.current > 110000) reread(); }, 120000);
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => { clearInterval(t); window.removeEventListener("focus", back); document.removeEventListener("visibilitychange", back); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { loadK(RATES_KEY).then(r => { if (alive.current && +r?.USD > 0) setUsdRate(+r.USD); }).catch(() => {}); }, []);

  const data = queue?.data;
  const loadedAt = queue?.at || 0;
  const nowMs = Date.now();

  /* The ERP's own listing for each Etsy one, and its stock card: by the Etsy
     id the listing carries, else by the SKU Etsy holds. */
  const erpByEtsy = useMemo(() => new Map(listings.filter(l => l?.platforms?.etsy?.listing_id).map(l => [String(l.platforms.etsy.listing_id), l])), [listings]);
  const stockById = useMemo(() => new Map(stock.map(s => [s.id, s])), [stock]);
  const stockBySku = useMemo(() => new Map(stock.filter(s => s?.sku).map(s => [String(s.sku).trim().toLowerCase(), s])), [stock]);
  const erpOf = row => erpByEtsy.get(row.id) || null;
  const cardOf = row => {
    const e = erpOf(row);
    return (e?.linked_stock_id && stockById.get(e.linked_stock_id)) || (row.sku && stockBySku.get(row.sku.trim().toLowerCase())) || null;
  };

  /* Put back up since the queue was read: renewed through the listing steps
     (the ERP listing went active, or took auto-renew, after the read). */
  const doneHere = row => {
    const e = erpOf(row);
    if (!e || !(Date.parse(e.updated_at || "") > loadedAt) || e.platforms?.etsy?.status !== "active") return false;
    return row.state === "expired" ? true : !!e.etsy_auto_renew;
  };
  const decided = useMemo(() => new Map(decisions.map(d => [String(d.id), d])), [decisions]);

  // Recorded once, so the Renewed list still knows it after the queue is read again.
  useEffect(() => {
    if (!data) return;
    for (const row of [...(data.expired || []), ...(data.ending || [])]) {
      if (!doneHere(row) || decided.get(row.id)?.decision === "renewed") continue;
      record({ id: row.id, decision: "renewed", at: new Date().toISOString(), by: who, title: row.title });
    }
  }, [listings, data]); // eslint-disable-line react-hooks/exhaustive-deps

  const record = item => {
    setDecisions(list => [item, ...list.filter(x => String(x.id) !== String(item.id))]);
    return saving(() => upsertItemK(RENEWALS_KEY, item, { prepend: true }));
  };
  const skip = async row => {
    try { await record({ id: row.id, decision: "skip", at: new Date().toISOString(), by: who, title: row.title, ends: row.ends }); }
    catch (e) {
      setDecisions(list => list.filter(x => String(x.id) !== row.id));
      showToast?.(`⚠ Couldn't save the skip: ${e.message}`);
    }
  };
  /* A plan is for one renewal: once the piece has been renewed after it was
     written, it's finished, so the next time the listing expires it comes
     back to be decided afresh rather than as an old to-do. */
  const planById = useMemo(() => new Map(plans.filter(p => {
    const d = decided.get(String(p.id));
    return !(d?.decision === "renewed" && Date.parse(d.at) > (Date.parse(p.at || "") || 0));
  }).map(p => [String(p.id), p])), [plans, decided]);
  /* Every photo of a listing, for the review: one Etsy call for the piece on
     screen, kept for the visit so going back costs nothing. */
  const photoCache = useRef(new Map());
  const loadPhotos = async row => {
    if (photoCache.current.has(row.id)) return photoCache.current.get(row.id);
    const d = await etsyFetch(`/api/etsy?action=renewal_listing&listing_id=${row.id}&reviews=1&_=${Date.now()}`);
    const list = (d.listing?.images || []).slice().sort((a, b) => (a.rank || 0) - (b.rank || 0))
      .map(im => ({ id: im.listing_image_id, src: im.url_fullxfull || im.url_570xN, full: im.url_570xN || "" }))
      .filter(m => m.src);
    // The video goes second, where Etsy shows it.
    const v = (d.listing?.videos || []).find(x => x.video_url && x.video_state !== "deleted");
    if (v) list.splice(Math.min(1, list.length), 0, { video: true, src: v.video_url, poster: v.thumbnail_url || "" });
    list.reviews = d.reviews || null;
    list.dims = ["item_width", "item_height", "item_length"].some(k => +d.listing?.[k] > 0) || textHasDims(d.listing?.title, d.listing?.description);
    photoCache.current.set(row.id, list);
    return list;
  };
  /* Takes a photo off the Etsy listing for good (after Manav confirms). */
  const deletePhoto = async (row, imageId) => {
    const tok = getToken ? await getToken() : null;
    const r = await fetch(`/api/etsy?action=delete_listing_image`, { method: "POST", cache: "no-store",
      headers: { "Content-Type": "application/json", ...(tok ? { "X-Etsy-Token": tok } : {}) },
      body: JSON.stringify({ listing_id: row.id, listing_image_id: imageId }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.error || `Etsy didn't answer (${r.status})`);
    const left = (photoCache.current.get(row.id) || []).filter(m => m.id !== imageId);
    photoCache.current.set(row.id, left);
    return left;
  };
  const etsyPost = async (url, body) => {
    const tok = getToken ? await getToken() : null;
    const r = await fetch(url, { method: "POST", cache: "no-store",
      headers: { "Content-Type": "application/json", ...(tok ? { "X-Etsy-Token": tok } : {}) }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.error) throw new Error(d.error || `Etsy didn't answer (${r.status})`);
    return d;
  };
  /* A reshoot straight onto the Etsy listing: the new photos go first, in the
     order picked; "replace" takes the old ones off once the new are up (or
     before, as many as Etsy's ten-photo limit needs). A new video replaces
     the old one, since Etsy holds one. */
  const uploadMedia = async (row, { photos = [], video = null, replace = false }, step) => {
    const d = await etsyFetch(`/api/etsy?action=renewal_listing&listing_id=${row.id}&_=${Date.now()}`);
    let old = (d.listing?.images || []).slice().sort((a, b) => (a.rank || 0) - (b.rank || 0)).map(im => im.listing_image_id);
    const over = old.length + photos.length - 10;
    if (photos.length > 10) throw new Error("Etsy takes 10 photos at most");
    if (over > 0 && !replace) throw new Error(`Etsy holds 10 photos and this listing has ${old.length}: tick "take the old photos off" or pick fewer`);
    const del = id => etsyPost(`/api/etsy?action=delete_listing_image`, { listing_id: row.id, listing_image_id: id });
    if (over > 0) { for (const id of old.slice(-over)) { step(`Making room…`); await del(id); } old = old.slice(0, -over); }
    for (let i = 0; i < photos.length; i++) {
      step(`Photo ${i + 1} of ${photos.length}…`);
      const url = await uploadToStorage(`etsy-uploads/renew-${row.id}-${Date.now()}-${i}.${(photos[i].name.split(".").pop() || "jpg").toLowerCase()}`, photos[i]);
      await etsyPost(`/api/etsy?action=upload_listing_image&listing_id=${row.id}`, { image_url: url, rank: i + 1 });
    }
    if (replace && photos.length) for (const id of old) { step("Taking the old photos off…"); await del(id); }
    if (video) {
      const url = await uploadToStorage(`etsy-uploads/renew-${row.id}-${Date.now()}.${(video.name.split(".").pop() || "mp4").toLowerCase()}`, video,
        { onProgress: p => step(`Video ${Math.round(p * 100)}%…`) });
      const was = (d.listing?.videos || []).find(x => x.video_id && x.video_state !== "deleted");
      if (was) { step("Taking the old video off…"); await etsyPost(`/api/etsy?action=delete_listing_video`, { listing_id: row.id, video_id: was.video_id }); }
      step("Sending the video to Etsy…");
      await etsyPost(`/api/etsy?action=upload_listing_video&listing_id=${row.id}`, { video_url: url, name: String(row.title || "video").slice(0, 60) });
    }
    photoCache.current.delete(row.id);
  };
  const setDims = (row, dims) => etsyPost(`/api/etsy?action=set_dimensions`, { listing_id: row.id, ...dims });
  // What Madiha has done on a remark (new photos, video, dimensions), kept on it.
  /* The change goes onto the saved copy, not onto this screen's: someone else
     may have changed the card since it was read here (a note Manav added, a
     step the other person ticked), and writing this screen's older copy back
     would wipe that. Saves on one card go one after another, so each reads
     what the one before it wrote. */
  const planLine = useRef(new Map());
  const patchPlan = (plan, patch) => {
    const id = String(plan.id), same = x => String(x.id) === id;
    setPlans(list => list.map(x => same(x) ? { ...x, ...patch } : x));
    const run = (planLine.current.get(id) || Promise.resolve()).then(() => saving(async () => {
      const theirs = DEMO_MODE ? null : ((await loadKFresh(PLANS_KEY).catch(() => null)) || []).find(same);
      const item = mergePlan(plan, theirs, patch);
      if (alive.current && theirs) setPlans(list => list.map(x => same(x) ? item : x));
      await upsertItemK(PLANS_KEY, item);
    })).catch(e => { showToast?.(`⚠ Couldn't save: ${e.message}`); });
    planLine.current.set(id, run);
    return run;
  };
  /* Saved straight away, one piece at a time. A "not worth it" files the skip
     too; changing it back to "worth it" takes that skip away again. */
  const savePlan = async (row, p) => {
    const item = { id: row.id, verdict: p.verdict, price: +p.price > 0 ? Math.round(+p.price) : 0, reprice: !!p.reprice || +p.price > 0,
      reshoot: !!p.reshoot, shootPhoto: !!p.reshoot && p.shootPhoto !== false, shootVideo: !!p.reshoot && p.shootVideo !== false, link: !!p.link, dims: !!p.dims, note: String(p.note || "").trim(), by: who, at: new Date().toISOString(), title: row.title,
      ...(p.verdict === "renew" ? { channels: channelsOf(p) } : {}),
      ...(p.verdict === "later" ? { until: new Date(Date.now() + LATER_DAYS * 86400000).toISOString() } : {}) };
    // Nothing in it for the team: straight to Manav's last step.
    if (item.verdict === "renew" && !teamWork(item)) Object.assign(item, { ready: true, readyBy: who, readyAt: item.at });
    const was = plans;
    setPlans(list => [item, ...list.filter(x => String(x.id) !== String(row.id))]);
    try {
      await saving(() => upsertItemK(PLANS_KEY, item, { prepend: true }));
      if (item.verdict === "skip") await record({ id: row.id, decision: "skip", at: item.at, by: who, title: row.title, ends: row.ends, note: item.note });
      else if (decided.get(row.id)?.decision === "skip") await unskip(row.id);
    } catch (e) {
      setPlans(was);
      showToast?.(`⚠ Couldn't save the plan: ${e.message}`);
      throw e;
    }
    return item;
  };
  const unskip = async id => {
    const was = decisions;
    setDecisions(list => list.filter(x => String(x.id) !== String(id)));
    try { await saving(() => deleteItemK(RENEWALS_KEY, String(id))); }
    catch (e) { setDecisions(was); showToast?.(`⚠ Couldn't bring it back: ${e.message}`); }
  };

  const allRows = useMemo(() => data ? [...(data.expired || []), ...(data.ending || [])] : [], [data]);
  const rowById = useMemo(() => new Map(allRows.map(r => [r.id, r])), [allRows]);
  /* Moved to the EarthEditions shop instead of renewed here: the ERP piece
     has an EE listing (draft, queued or live) and this Atyahara one is not on
     sale. Renewing it too would put the piece on both shops, so it leaves the
     list — shown as a count, not written anywhere. */
  const movedToEE = row => {
    const e = erpOf(row), ee = e?.platforms?.etsy_ee;
    return !!(ee?.listing_id && ee.status !== "deleted" && e.platforms?.etsy?.status !== "active");
  };
  // Renewed from here once, and expired again since (four months on): back in the queue.
  const again = row => { const d = decided.get(row.id); return d?.decision === "renewed" && row.state === "expired" && row.ends * 1000 > Date.parse(d.at); };
  const open = row => (!decided.has(row.id) || again(row)) && !doneHere(row) && !movedToEE(row);
  // Ending ones that renew themselves already need nothing.
  const lists = useMemo(() => ({
    expired: (data?.expired || []).filter(open),
    ending: (data?.ending || []).filter(r => !r.auto && open(r)),
    skipped: decisions.filter(d => d.decision === "skip"),
    renewed: decisions.filter(d => d.decision === "renewed"),
  }), [data, decisions, listings, planById]); // eslint-disable-line react-hooks/exhaustive-deps
  const autoCount = (data?.ending || []).filter(r => r.auto).length;
  const movedCount = (data?.expired || []).filter(r => !decided.has(r.id) && movedToEE(r)).length;
  useEffect(() => { if (data) onCount?.(lists.expired.length + lists.ending.length); }, [lists, data]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Read recently enough. One Etsy couldn't answer for is left a few minutes
     before it's asked again, so a bad listing can't hold the batches in a loop. */
  const fresh = row => {
    const s = stats[row.id];
    if (!s) return false;
    const age = Date.now() - (s.at || 0);
    return s.error ? age < 10 * 60000 : age < STATS_TTL[row.state === "active" ? "active" : "expired"];
  };

  /* The ledger windows this list needs: from now back to its oldest listing,
     three years at most. A finished window is kept for good; the current one,
     or one that failed, is read again after a while. */
  const work = useMemo(() => mode === "decide" ? lists[view] || []
    : mode === "todo" ? [...lists.expired, ...lists.ending].filter(r => remark(planById.get(r.id)) && !planById.get(r.id).ready)
    : mode === "check" ? [...lists.expired, ...lists.ending].filter(r => handedBack(planById.get(r.id))) : [], [mode, view, lists, planById]);
  const nowS = Math.floor(nowMs / 1000), kNow = winOf(nowS), kFloor = kNow - MAX_WINDOWS + 1;
  const kMin = Math.max(kFloor, winOf(work.reduce((m, r) => Math.min(m, r.first || m), nowS)), 0);
  const winFresh = w => !!w && (w.error ? Date.now() - (w.at || 0) < 10 * 60000 : w.final || Date.now() - (w.at || 0) < 3600000);
  const missingWins = [];
  for (let k = kNow; k >= kMin; k--) if (!winFresh(ledger[k])) missingWins.push(k);
  // Read back without a gap from now: costs are counted from the oldest of these.
  let kLow = null;
  for (let k = kNow; k >= kFloor && ledger[k] && !ledger[k].error; k--) kLow = k;
  const coverFrom = kLow == null ? 0 : EPOCH + kLow * WIN;
  const idx = useMemo(() => ledgerIndex(ledger), [ledger]);
  const hist = useMemo(() => termHistory(idx), [idx]);
  const odds = useMemo(() => renewOdds(hist, Math.floor(Date.now() / 1000)), [hist]);
  const soldIn = useMemo(() => soldInCounts(hist), [hist]);

  /* Every sale in the last year with its stone and shape, read once from the
     ledger windows — what "similar pieces that sold" is picked from. The
     stones the stock and listings already name are what a title is matched to. */
  const vocab = useMemo(() => [...new Set([...stock.map(x => x?.material), ...listings.map(l => l?.material)]
    .map(v => String(v || "").toLowerCase().trim()).filter(v => v.length >= 4 && v !== "other"))].sort((a, b) => b.length - a.length), [stock, listings]);
  const soldYear = useMemo(() => {
    const titles = {}, out = [], since = Math.floor(Date.now() / 1000) - 365 * 86400;
    for (const w of Object.values(ledger)) if (w && !w.error) Object.assign(titles, w.titles || {});
    for (const w of Object.values(ledger)) for (const x of (w && !w.error && w.sales) || []) {
      if (x[5] < since || !(x[3] > 0)) continue;   // the last year, and not cancelled or refunded in full
      out.push({ lid: x[1], qty: x[4], paid: x[3] / x[4], unit: x[7] || x[3] / x[4], ts: x[5], title: unescape(titles[x[1]] || "") });
    }
    const piece = new Map();
    for (const x of out) {
      if (!piece.has(x.lid)) piece.set(x.lid, pieceOf(x.title, erpByEtsy.get(x.lid), vocab));
      Object.assign(x, piece.get(x.lid));
    }
    return out;
  }, [ledger, erpByEtsy, vocab]);
  // "Nothing like it sold" is only said once the whole year has been read.
  const simReady = kLow != null && kLow <= winOf(nowS - 365 * 86400);

  /* Sales are one Etsy request per listing, so they're read in batches, and
     the ledger a few windows at a time; one Etsy call in flight, so the two
     never share Etsy's per-second allowance. The rows on screen first, then
     the ledger, then the rest of the list in the background while this tab is
     open (sorting by best seller needs them all). Kept on this device, so the
     next visit has them. An answer is kept whatever the screen did meanwhile —
     it's filed by listing id or window. */
  const missing = work.filter(r => !fresh(r) && !customOrder(r.title));

  const judged = useMemo(() => work.map(row => {
    const st = stats[row.id], card = cardOf(row), e = economics(row, idx, coverFrom, nowS), erp = erpOf(row);
    const sim = simReady && !customOrder(row.title) ? similarFor(row, pieceOf(row.title, erp, vocab), soldYear) : null;
    // Its unsold terms so far, and how renewing after as many has gone for the rest of the shop.
    const terms = hist.get(row.id)?.starts.length || (e?.covered ? e.terms : 0);
    const o = terms ? odds[Math.min(terms, 4) - 1] : null;
    const simIn = (sim?.lids || []).map(l => hist.get(l)?.soldIn).filter(Boolean);
    const itemIn = Object.fromEntries((sim?.items || []).map(x => [x.lid, hist.get(x.lid)?.soldIn || 0]));
    return { row, st, card, e, erp, sim, o, simIn, itemIn, plan: planById.get(row.id) || null, ...oddsNudge(nudge(verdict(row, st, card, nowMs, e, idx.fee), st, sim), st, o) };
  }), [work, stats, stock, listings, idx, coverFrom, soldYear, simReady, vocab, hist, odds, planById]); // eslint-disable-line react-hooks/exhaustive-deps
  const queueRows = useMemo(() => [...lists.expired, ...lists.ending], [lists]);
  /* Etsy's own count of expired listings, and where each one is here, so the
     two add up: to decide, with the team, back with Manav, put off, not renewed, moved to the
     other shop, renewed since the list was read, or expired too long ago to
     be read (four years; the server stops at 1,200 listings). */
  const tally = useMemo(() => {
    const t = { decide: 0, team: 0, check: 0, later: 0, skipped: 0, moved: 0, renewed: 0 };
    for (const r of data?.expired || []) {
      const pl = planById.get(r.id), d = decided.get(r.id);
      if (open(r)) t[remark(pl) ? (pl.ready ? "check" : "team") : resting(pl) ? "later" : "decide"]++;
      else if (d?.decision === "skip") t.skipped++;
      else if (d?.decision === "renewed" || doneHere(r)) t.renewed++;
      else t.moved++;
    }
    const etsy = +data?.counts?.expired || 0;
    return { ...t, etsy, older: Math.max(0, etsy - (data?.expired || []).length) };
  }, [data, decided, planById, listings]); // eslint-disable-line react-hooks/exhaustive-deps
  const toDecide = queueRows.filter(r => !waiting(planById.get(r.id))).length;
  const forTeam = queueRows.filter(r => remark(planById.get(r.id)) && !planById.get(r.id).ready);
  const forCheck = queueRows.filter(r => handedBack(planById.get(r.id)));
  const stuck = forTeam.filter(r => planById.get(r.id)?.problem).length;
  /* An admin who isn't the one writing the remarks (they are all someone
     else's) opens on the team's list, as everyone else does. */
  useEffect(() => {
    if (pickedMode.current || !admin || !forTeam.length) return;
    if (plans.some(p => remark(p) && p.by && p.by !== who) && !plans.some(p => remark(p) && p.by === who)) setModeRaw("todo");
  }, [plans, who, admin, forTeam.length]);
  const undecided = judged.filter(j => !waiting(j.plan));
  const counts = undecided.reduce((m, j) => (m[j.v] = (m[j.v] || 0) + 1, m), {});
  // Recent sales count most, but a listing that has sold for years isn't buried under one good month.
  const rank = j => (j.st?.u120 || 0) * 1000 + (j.st?.u365 || 0) * 100 + (j.st?.units || 0) * 10 + (j.row.favs || 0) / 10;
  /* "Do first": the suggested renewals with the best sellers on top, then the
     doubtful ones, then the suggested skips. A custom order or an empty stock
     card goes last: there is nothing to renew it for. */
  const tier = j => j.hard ? 4 : j.v === "renew" ? 0 : j.v === "maybe" ? 1 : j.v === "skip" ? 3 : 2;
  const doFirst = (a, b) => tier(a) - tier(b) || rank(b) - rank(a) || (b.card ? 1 : 0) - (a.card ? 1 : 0) || b.row.ends - a.row.ends;
  /* The team's list goes box by box, so a box is pulled once. What is waiting
     on Manav is at the top for him and at the bottom for everyone else. */
  const boxOf = j => String(j.card?.location || "");
  const byBox = (a, b) => ((a.plan?.problem ? 1 : 0) - (b.plan?.problem ? 1 : 0)) * (admin ? -1 : 1)
    || (boxOf(a) ? 0 : 1) - (boxOf(b) ? 0 : 1)
    || boxOf(a).localeCompare(boxOf(b), undefined, { numeric: true, sensitivity: "base" })
    || String(a.plan?.at || "").localeCompare(String(b.plan?.at || ""));
  // Every word must appear somewhere: title, Etsy id, SKU, stock card, ERP title.
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = (...v) => !terms.length || (h => terms.every(t => h.includes(t)))(v.filter(Boolean).join(" ").toLowerCase());
  const planned = mode === "todo" || mode === "check";   // the lists of plans, not of listings to decide
  // Cards that still need one kind of work, so the photos (say) can be done in one go.
  const needs = (j, k) => !!j.plan && teamSteps(j.plan, j.card).some(s => s.key === k && !s.done);
  const jobCount = k => mode === "todo" ? judged.filter(j => needs(j, k)).length : 0;
  const visible = (planned ? judged : undecided)
    .filter(j => planned || only === "all" || j.v === only)
    .filter(j => mode !== "todo" || job === "all" || needs(j, job))
    .filter(j => hits(unescape(j.row.title || ""), j.row.id, j.row.sku, j.card?.sku, j.card?.material, j.card?.location, j.erp?.title, j.erp?.material))
    .sort(mode === "todo" ? byBox : mode === "check" ? (a, b) => String(a.plan?.readyAt || "").localeCompare(String(b.plan?.readyAt || "")) : sort === "first" ? doFirst
      : sort === "best" ? (a, b) => rank(b) - rank(a) || b.row.ends - a.row.ends
      : sort === "price" ? (a, b) => (+b.row.price || 0) - (+a.row.price || 0) || rank(b) - rank(a) || b.row.ends - a.row.ends
      : view === "ending" ? (a, b) => a.row.ends - b.row.ends : (a, b) => b.row.ends - a.row.ends);

  const flight = useRef(false);
  const [busy, setBusy] = useState("");   // "" | "stats" | "ledger" | "briefs"
  // Pictures of the similar pieces on screen: one listing_brief call for up to a hundred.
  const briefIds = [...new Set(visible.slice(0, shown).flatMap(j => (j.sim?.items || []).map(x => x.lid)))].filter(id => !briefs[id]);
  useEffect(() => {
    if (!ready || flight.current) return;
    const onScreen = new Set(visible.slice(0, shown).map(j => j.row.id));
    const seen = missing.filter(r => onScreen.has(r.id));
    const job = !statsErr && seen.length ? { kind: "stats", rows: seen.slice(0, BATCH) }
      : !ledgerErr && missingWins.length ? { kind: "ledger", ks: missingWins.slice(0, 3) }
      : briefIds.length ? { kind: "briefs", ids: briefIds.slice(0, 100) }
      : !statsErr && missing.length ? { kind: "stats", rows: missing.slice(0, BATCH) } : null;
    if (!job) return;
    flight.current = true;
    setBusy(job.kind);
    const done = () => { flight.current = false; if (alive.current) setBusy(""); };
    if (job.kind === "stats") {
      // Expired ones are named, so the server may hand back another screen's week-old read of them.
      etsyFetch(`/api/etsy?action=renewal_stats&ids=${job.rows.map(r => r.id).join(",")}&exp=${job.rows.filter(r => r.state === "expired").map(r => r.id).join(",")}&_=${Date.now()}`)
        .then(d => {
          if (!alive.current) return;
          const at = Date.now();
          setStats(prev => {
            const next = { ...prev };
            for (const [id, st] of Object.entries(d.stats || {})) next[id] = { ...st, at };
            // Only what this queue still holds is worth keeping on the device.
            store.set(STATS_CACHE, Object.fromEntries(Object.entries(next).filter(([id, st]) => rowById.has(id) && !st.error)));
            return next;
          });
        })
        .catch(e => { if (alive.current) setStatsErr(e.message || "Couldn't read sales"); })
        .finally(done);
    } else if (job.kind === "briefs") {
      // A listing Etsy no longer has comes back missing; it's noted, so it isn't asked again.
      const keep = items => setBriefs(prev => {
        const next = { ...prev };
        for (const id of job.ids) next[id] = { missing: true };
        for (const b of items) next[b.id] = { img: b.img || "", title: unescape(b.title), state: b.state || "" };
        store.set(BRIEFS_CACHE, next);
        return next;
      });
      etsyFetch(`/api/etsy?action=listing_brief&ids=${job.ids.join(",")}&_=${Date.now()}`)
        .then(d => { if (alive.current) keep(d.items || []); })
        .catch(() => { if (alive.current) keep([]); })
        .finally(done);
    } else {
      etsyFetch(`/api/etsy?action=renewal_ledger&k=${job.ks.join(",")}&_=${Date.now()}`)
        .then(d => {
          if (!alive.current) return;
          const at = Date.now();
          setLedger(prev => {
            const next = { ...prev };
            for (const w of d.windows || []) if (w && Number.isFinite(w.k)) next[w.k] = { ...w, at };
            for (const k of Object.keys(next)) if (+k < kFloor) delete next[k];
            store.set(LEDGER_CACHE, Object.fromEntries(Object.entries(next).filter(([, w]) => !w.error)));
            return next;
          });
        })
        .catch(e => { if (alive.current) setLedgerErr(e.message || "Couldn't read Etsy's ledger"); })
        .finally(done);
    }
  }, [ready, missing.length, missingWins.length, briefIds.length, busy, statsErr, ledgerErr, view, shown, data]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Deleted on Etsy since the queue was read: off the queue (and its saved
     copy) now, rather than counted in what renewing would cost. */
  const dropGone = id => setQueue(q => {
    if (!q?.data) return q;
    const keep = rows => (rows || []).filter(r => r.id !== id);
    const next = { ...q, data: { ...q.data, expired: keep(q.data.expired), ending: keep(q.data.ending) } };
    store.set(QUEUE_CACHE, next);
    return next;
  });
  // What Etsy now holds for a listing (a price or count it has just taken), shown on its row at once.
  const patchRow = (id, change) => setQueue(q => {
    if (!q?.data) return q;
    const fix = rows => (rows || []).map(r => r.id === id ? { ...r, ...change } : r);
    const next = { ...q, data: { ...q.data, expired: fix(q.data.expired), ending: fix(q.data.ending) } };
    store.set(QUEUE_CACHE, next);
    return next;
  });

  const renew = async (j, mode) => {
    setOpening(j.row.id);
    try {
      const out = await onRenew(j.row, mode, j.plan);
      if (out?.gone) dropGone(j.row.id);
    }
    catch (e) { showToast?.(`⚠ Couldn't open it: ${e.message}`, 8000); }
    if (alive.current) setOpening("");
  };

  /* One click: the listing goes back on Etsy as it is. An expired one is
     renewed for four months ($0.20); one still on sale gets auto-renew, since
     Etsy can't renew early. A new price from the plan is set first. */
  const renewNow = async (j, opts = {}) => {
    const { row, plan } = j;
    // The sheet states the price outright (0: leave it as Etsy has it), and that wins over the plan's.
    const aim = "price" in opts ? Math.round(+opts.price || 0) : plan?.verdict === "renew" && +plan.price > 0 ? Math.round(+plan.price) : 0;
    const price = aim && aim !== Math.round(+row.price) ? aim : 0;
    // How many to sell, when Manav set a number other than Etsy's. Options hold a count each, so those stay as they are.
    const want = Math.round(+opts.qty || 0);
    const qty = want > 0 && want !== Math.round(+row.qty || 0) && !row.variations ? want : 0;
    // A listing with options has a price for each: one figure would flatten them, so that one takes the full steps.
    if (price && row.variations) { setReview(null); renew(j); return false; }
    const expired = row.state === "expired";
    // For a message that says exactly where a failure left things: what Etsy was asked to change, and what else already went through.
    const what = [price && `new price (${inr(price)})`, qty && `count (${qty})`].filter(Boolean).join(" and ");
    const also = opts.also ? ` ${opts.also} already went through.` : "";
    const why = e => String(e?.message || e || "no reason given").replace(/\.$/, "");
    let took = false;
    if (alive.current) setRenewing(row.id);
    try {
      if (price || qty) {
        try { await etsyPost(`/api/etsy?action=update_inventory&listing_id=${row.id}`, { ...(price ? { price } : {}), ...(qty ? { quantity: qty } : {}) }); }
        catch (e) {
          showToast?.(`⚠ Not renewed. Etsy refused the ${what}: ${why(e)}. No fee was spent.${also}`, 12000);
          if (alive.current) setRenewing("");
          return false;
        }
        took = true;
        patchRow(row.id, { ...(price ? { price } : {}), ...(qty ? { qty } : {}) });
      }
      try { await etsyPost(`/api/etsy?action=update_listing&listing_id=${row.id}`, expired ? { state: "active" } : { should_auto_renew: true }); }
      catch (e) {
        /* Etsy can answer a renewal with an error and still put the listing
           back up, so what the listing is now settles it. One Etsy has deleted
           can't be renewed: it opens in the steps, to list as new. */
        const tok = getToken ? await getToken() : null;
        const r = await fetch(`/api/etsy?action=renewal_listing&listing_id=${row.id}&_=${Date.now()}`, { headers: tok ? { "X-Etsy-Token": tok } : {}, cache: "no-store" }).catch(() => null);
        const now = r ? await r.json().catch(() => ({})) : {};
        if (now.gone) { if (alive.current) setRenewing(""); setReview(null); renew(j); return false; }
        if (!(expired ? now.listing?.state === "active" : now.listing?.should_auto_renew)) throw e;
      }
      onRenewed?.(row, { price, qty, auto: !expired });
      // quiet: the caller says it all in one message (an earlier toast's timer would cut a second one short).
      if (!opts.quiet) showToast?.(expired ? `✓ Back on Etsy for four months${price ? ` at ${inr(price)}` : ""}${qty ? `, ${qty} to sell` : ""}` : "✓ Auto-renew is on. Etsy renews it when it ends.");
      try { await record({ id: row.id, decision: "renewed", at: new Date().toISOString(), by: who, title: row.title, ...(price ? { price } : {}) }); }
      catch (e) { showToast?.(`⚠ It is renewed on Etsy, but that couldn't be saved here: ${e.message}`, 9000); }
      if (alive.current) setRenewing("");
      return true;
    } catch (e) { showToast?.(`⚠ Etsy didn't ${expired ? "renew it" : "turn on auto-renew"}: ${why(e)}.${took ? ` It did take the ${what}, so the listing shows that now.` : ""}${also}`, 12000); }
    if (alive.current) setRenewing("");
    return false;
  };
  /* What the sheet's "List it" does. The other places go first (a new price
     saved, the piece put up or updated): if one refuses, nothing is renewed,
     so no fee is spent, and the message says which and why. Etsy is renewed
     last, at the price and count on the sheet. */
  const listOne = async (j, { price = 0, qty = 0, others = [] } = {}) => {
    const up = [];
    if (alive.current) setGoing(j.row.id);
    try {
      for (const o of others) {
        try {
          if (!onPublish) throw new Error("publishing isn't available here");
          const out = await onPublish(j.row, o.key, { price: o.price, etsyPrice: price, qty });
          up.push(`${channelName(o.key)}${out?.queued ? " (as a draft, live from the queue)" : ""}`);
        } catch (e) {
          showToast?.(`⚠ ${channelName(o.key)} didn't take it: ${e.message}. Nothing was renewed on Etsy${up.length ? `; ${up.join(" and ")} went through` : ""}.`, 12000);
          return false;
        }
      }
      if (!(await renewNow(j, { price, qty, quiet: up.length > 0, also: up.join(" and ") }))) return false;   // not renewed: its own message says why
      if (up.length) showToast?.(`✓ ${j.row.state === "expired" ? "Renewed on Etsy" : "Auto-renew on"}, and ${up.join(" and ")}`, 7000);
      return true;
    } catch (e) { showToast?.(`⚠ ${e.message}`, 9000); return false; }
    finally { if (alive.current) setGoing(""); }
  };
  // Pressed while another is going live: it waits its turn (inTurn), and its button says so.
  const listNow = (j, opts) => inTurn(j.row.id, () => listOne(j, opts));
  /* "Don't renew, it's sold": the skip, and the piece shown as Sold on
     eartheditions.co (put there first, never on sale, if the site didn't have
     it). The store goes first: if it can't be done the row stays, with why. */
  const soldOnStore = async row => {
    if (selling) return;
    setSelling(row.id);
    try {
      if (!onSold) throw new Error("the store can't be reached from here");
      const out = await onSold(row);
      const was = decided.get(row.id);
      const at = new Date().toISOString();
      try { await record({ ...(was?.decision === "skip" ? was : { id: row.id, decision: "skip", at, by: who, title: row.title, ends: row.ends }), sold: true, soldAt: at, soldBy: who, soldUrl: out?.url || "", soldWas: out?.was || "" }); }
      catch (e) { showToast?.(`⚠ It is Sold on eartheditions.co, but that couldn't be saved here: ${e.message}`, 9000); if (alive.current) setSelling(""); return; }
      showToast?.("✓ Not renewed. Showing as Sold on eartheditions.co", 6000);
    } catch (e) { showToast?.(`⚠ Couldn't mark it sold on Earth Editions: ${e.message}`, 9000); }
    if (alive.current) setSelling("");
  };
  /* Brought back from Done. One that was marked Sold comes off Sold on the
     site first, back to what it was (on sale, or hidden), so the site and the
     queue agree. If the site can't be changed, it stays where it is. */
  const unsell = async d => {
    if (selling) return;
    const id = String(d.id);
    setSelling(id);
    try {
      if (!onUnsold) throw new Error("the store can't be reached from here");
      const now = await onUnsold({ id, title: d.title || "" }, d.soldWas || "");
      await unskip(id);
      showToast?.(`✓ Back in the queue. ${now === "active" ? "On sale again on eartheditions.co" : now === "sold" ? "It was Sold on eartheditions.co before, so that stays" : "No longer shown as Sold on eartheditions.co (hidden there)"}`, 8000);
    } catch (e) { showToast?.(`⚠ Couldn't take Sold off eartheditions.co, so it stays here: ${e.message}`, 10000); }
    if (alive.current) setSelling("");
  };
  const sendToTeam = async (j, p) => { const item = await savePlan(j.row, p); showToast?.(item?.ready ? "✓ In step 3, for you to make live" : "✓ Sent to the team"); };
  const linkStock = async (j, card) => {
    try {
      if (!onLinkStock) throw new Error("linking isn't available here");
      await onLinkStock(j.row, card);
      if (j.plan) await patchPlan(j.plan, { stockOk: card.id, stockBy: who, stockAt: new Date().toISOString() });
      showToast?.(`✓ Linked to ${card.sku || card.material || "its stock card"}${card.location ? `, ${card.location}` : ""}`);
    } catch (e) { showToast?.(`⚠ Couldn't link it: ${e.message}`, 8000); throw e; }
  };
  // Something stops the work (the piece can't be found, it's chipped): said in a line, and Manav sees it first.
  const reportProblem = (plan, text) => patchPlan(plan, { problem: text, problemBy: who, problemAt: new Date().toISOString() });
  /* The stock card made or changed in the step: saved, tied to the listing,
     and its count of pieces kept on the plan for Manav's check. */
  const saveStock = async (j, fields, editId) => {
    try {
      if (!onSaveStock) throw new Error("stock can't be saved from here");
      const card = await onSaveStock(j.row, fields, editId);
      const pcs = cardPcs(card);
      await patchPlan(j.plan, { stockOk: card.id, stockBy: who, stockAt: new Date().toISOString(), ...(pcs > 0 ? { qty: pcs } : {}) });
      showToast?.(editId ? "✓ Stock card saved" : `✓ New stock card${card.sku ? ` ${card.sku}` : ""}, linked`);
    } catch (e) { showToast?.(`⚠ Couldn't save the stock card: ${e.message}`, 8000); throw e; }
  };
  // The card it has is the right one, as it stands.
  const confirmStock = (j, card) => patchPlan(j.plan, { stockOk: card.id, stockBy: who, stockAt: new Date().toISOString() });
  // The team's part is finished: the card goes to Manav's last step.
  const handBack = async j => {
    await patchPlan(j.plan, { ready: true, readyBy: who, readyAt: new Date().toISOString(), back: "" });
    showToast?.(admin ? "✓ Moved to step 3" : "✓ Sent to Manav to check");
  };
  // Not right yet: back to the team, with what to fix.
  const sendBack = async (j, text) => {
    await patchPlan(j.plan, { ready: false, back: String(text || "").trim(), backBy: who, backAt: new Date().toISOString() });
    showToast?.("↩ Back with the team");
  };
  // The check cards read their photos one after another, not thirty Etsy calls at once.
  const photoLine = useRef(Promise.resolve());
  const loadPhotosInLine = row => photoCache.current.has(row.id) ? Promise.resolve(photoCache.current.get(row.id))
    : (photoLine.current = photoLine.current.catch(() => {}).then(() => loadPhotos(row)));
  const stepCard = (j, stage) => (
    <StepCard key={j.row.id} j={j} admin={admin} stage={stage} focus={stage === "team" && job !== "all" ? job : ""} stock={stock} vocab={vocab}
      busy={renewing === j.row.id || going === j.row.id} lined={queued.includes(j.row.id)} opening={opening === j.row.id}
      onRenewNow={opts => listNow(j, opts)} salePct={salePct} storeFrom={storeFrom}
      onFull={() => renew(j, "edit")}
      onLink={card => linkStock(j, card)} onSaveStock={(f, id) => saveStock(j, f, id)} onConfirmStock={card => confirmStock(j, card)}
      onProblem={text => reportProblem(j.plan, text)} onHandBack={() => handBack(j)} onSendBack={text => sendBack(j, text)} onSkip={() => skip(j.row)} onSold={() => soldOnStore(j.row)} selling={selling === j.row.id} loadPhotos={loadPhotosInLine}
      who={who} showToast={showToast} onUpload={(o, step) => uploadMedia(j.row, o, step)} onDims={d => setDims(j.row, d)} onPatch={p => patchPlan(j.plan, p)} />
  );

  const phone = mob();
  const small = { fontSize: 11.5, color: C.inkFaint };
  const pill = (active, onClick, children) => (
    <button type="button" onClick={onClick} style={{ border: "none", background: active ? C.card : "transparent", color: active ? C.ink : C.inkMid, fontWeight: active ? 800 : 600, fontSize: 12, padding: "5px 10px", borderRadius: 7, cursor: "pointer" }}>{children}</button>
  );
  const chip = (on, onClick, label) => (
    <button type="button" onClick={onClick}
      style={{ padding: "7px 13px", borderRadius: 20, fontSize: 12.5, fontWeight: on ? 800 : 600, cursor: "pointer", whiteSpace: "nowrap",
        border: `1.5px solid ${on ? C.ink : C.border}`, background: on ? C.ink : C.surface, color: on ? "#FAF0DC" : C.ink }}>{label}</button>
  );
  // n: the count beside the name (null for none). hot: something is waiting there for Manav.
  const bigTab = (key, title, n, sub, warn, hot) => (
    <button key={key} type="button" onClick={() => setMode(key)}
      style={{ flex: phone ? 1 : "none", minWidth: phone ? 0 : 178, textAlign: phone ? "center" : "left", padding: phone ? "8px 4px" : "11px 16px", borderRadius: 12, cursor: "pointer",
        border: `1.5px solid ${mode === key ? C.ink : hot ? C.green : C.border}`, background: mode === key ? C.ink : hot ? C.greenBg : C.surface, color: mode === key ? "#FAF0DC" : C.ink }}>
      {phone ? <>
        <div style={{ fontSize: 12, fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{title}{warn ? " ⚠" : ""}</div>
        <div style={{ fontSize: 17, fontWeight: 800, lineHeight: 1.2 }}>{n == null ? "✓" : n}</div>
      </> : <>
        <div style={{ fontSize: 16, fontWeight: 800, whiteSpace: "nowrap" }}>{title}{n == null ? "" : ` · ${n}`}</div>
        <div style={{ fontSize: 11.5, marginTop: 2, opacity: warn ? 1 : 0.72, color: warn && mode !== key ? C.amber : "inherit", fontWeight: warn ? 700 : 400 }}>{sub}</div>
      </>}
    </button>
  );
  const more = left => visible.length > shown && <button type="button" onClick={() => setShown(n => n + PAGE)}
    style={{ display: "block", margin: "14px auto 0", border: `1px solid ${C.border}`, background: C.surface, color: C.ink, borderRadius: 9, padding: "10px 18px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
    Show {Math.min(PAGE, visible.length - shown)} more{left ? ` · ${visible.length - shown} left` : ""}</button>;
  const search = (
    <input value={q} onChange={e => { setQ(e.target.value); setShown(PAGE); }} placeholder="Search title, SKU, stone, box…"
      style={{ ...FI(), width: phone ? "100%" : 230, fontSize: 12.5, padding: "6px 12px", borderRadius: 20, boxSizing: "border-box" }} />
  );

  return (
    <div>
      {/* heading */}
      <div style={{ display: "flex", alignItems: "flex-end", gap: 12, flexWrap: "wrap", marginBottom: 12 }}>
        <div style={{ flex: 1, minWidth: 240 }}>
          <div style={{ fontFamily: serif, fontSize: 28, color: C.ink, lineHeight: 1.1 }}>Renew on Etsy</div>
          <div style={{ fontSize: 12.5, color: C.inkMid, marginTop: 4, lineHeight: 1.5 }}>
            {mode === "decide" ? `For each listing: renew it as it is, give it to the team with what to fix first, or don't renew. Renewing costs $${RENEW_USD.toFixed(2)} for four months.`
              : mode === "todo" ? (admin ? "What the team is preparing. A card moves to step 3 when they send it back to you."
                : "Do the steps on each card, top to bottom, then send it to Manav. He checks it and puts it back on sale.")
              : mode === "check" ? "The team has finished these. Look over the photos, size and stock card, then make each one live. Not right? Send it back."
              : "What has been renewed from here, and what was left off."}
          </div>
        </div>
        <div style={{ ...small, textAlign: "right" }}>
          {loading ? "Reading Etsy…" : loadedAt ? `Read ${nowMs - loadedAt < 3600000 ? `${Math.max(1, Math.round((nowMs - loadedAt) / 60000))} min` : `${Math.round((nowMs - loadedAt) / 3600000)} h`} ago` : ""}
          {" "}<button type="button" onClick={() => { loadQueue(true); reread(); }} disabled={loading} style={{ marginLeft: 6, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, borderRadius: 7, padding: "5px 10px", fontSize: 12, fontWeight: 700, cursor: loading ? "wait" : "pointer" }}>↻ Refresh</button>
        </div>
      </div>

      {err && <div style={{ background: C.redBg, color: C.red, borderRadius: 10, padding: "10px 14px", fontSize: 13, marginBottom: 12 }}>⚠ Couldn't read the listings from Etsy: {err}</div>}
      {!data && loading && <div style={{ padding: 40, textAlign: "center", color: C.inkMid, fontSize: 13 }}>Reading expired and ending listings from Etsy… (a few seconds)</div>}

      {data && <>
        <div style={{ display: "flex", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
          {admin && bigTab("decide", phone ? "1 Decide" : "1 · You decide", toDecide, "Renew, give to the team, or don't renew")}
          {bigTab("todo", !admin ? "To do" : phone ? "2 Team" : "2 · Team prepares", forTeam.length, stuck ? `⚠ ${stuck} waiting on Manav` : "Stock card, size, photos", !!stuck)}
          {admin && bigTab("check", phone ? "3 Make live" : "3 · You make it live", forCheck.length, forCheck.length ? "The team has finished these" : "Comes back here when the team is done", false, forCheck.length > 0)}
          {bigTab("done", "Done", null, `${lists.renewed.length} renewed · ${lists.skipped.length} not renewed`)}
        </div>

        {mode === "decide" && review && (
          <Review list={review.list} i={review.i} planById={planById} usdRate={usdRate} nowMs={nowMs}
            onSave={savePlan} onRenewNow={j => inTurn(j.row.id, () => renewNow(j))} onMove={i => setReview(r => ({ ...r, i }))} onClose={() => setReview(null)} loadPhotos={loadPhotos} deletePhoto={deletePhoto} showToast={showToast} />
        )}

        {mode === "decide" && !review && <>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10, alignItems: "center" }}>
            {chip(view === "expired", () => { setView("expired"); setShown(PAGE); setOnly("all"); }, `Expired · ${lists.expired.filter(r => !waiting(planById.get(r.id))).length}`)}
            {chip(view === "ending", () => { setView("ending"); setShown(PAGE); setOnly("all"); }, `Ending in ${data.days} days · ${lists.ending.filter(r => !waiting(planById.get(r.id))).length}`)}
            <div style={{ flex: 1 }} />
            {search}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
            <span style={{ ...small, marginRight: 2 }}>Suggested</span>
            {pill(only === "all", () => { setOnly("all"); setShown(PAGE); }, `All ${undecided.length}`)}
            {pill(only === "renew", () => { setOnly("renew"); setShown(PAGE); }, `Renew ${counts.renew || 0}`)}
            {pill(only === "maybe", () => { setOnly("maybe"); setShown(PAGE); }, `Maybe ${counts.maybe || 0}`)}
            {pill(only === "skip", () => { setOnly("skip"); setShown(PAGE); }, `Skip ${counts.skip || 0}`)}
            <div style={{ flex: 1 }} />
            <span style={{ ...small, marginRight: 2 }}>Order</span>
            {pill(sort === "first", () => setSort("first"), "Do first")}
            {pill(sort === "recent", () => setSort("recent"), view === "ending" ? "Ending soonest" : "Ended most recently")}
            {pill(sort === "best", () => setSort("best"), "Best sellers")}
            {pill(sort === "price", () => setSort("price"), "Price high to low")}
            <button type="button" disabled={!visible.length} title="One listing at a time, full screen, with its photos"
              onClick={() => { const list = visible.filter(j => !resting(j.plan)); setReview({ list, i: 0 }); }}
              style={{ marginLeft: 6, padding: "6px 12px", borderRadius: 8, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 12, cursor: visible.length ? "pointer" : "default" }}>
              ▶ One by one</button>
          </div>
          {view === "expired" && tally.etsy > 0 && <div style={{ ...small, marginBottom: 8, lineHeight: 1.5 }}>
            Etsy counts <b style={{ color: C.inkMid }}>{tally.etsy} expired</b>: {[
              `${tally.decide} to decide`,
              tally.team && `${tally.team} with the team`,
              tally.check && `${tally.check} back with you to make live`,
              tally.later && `${tally.later} put off`,
              tally.skipped && `${tally.skipped} not renewed`,
              tally.moved && `${tally.moved} moved to EarthEditions`,
              tally.renewed && `${tally.renewed} renewed just now`,
              tally.older && `${tally.older} expired over four years ago (not shown)`,
            ].filter(Boolean).join(" · ")}
          </div>}
          {sort === "first" && missing.length > 0 && !statsErr && <div style={{ ...small, marginBottom: 8 }}>Reading sales for {missing.length} more listing{missing.length === 1 ? "" : "s"}; the order settles as they come in.</div>}
          {statsErr && <div style={{ background: C.amberBg, color: C.amber, borderRadius: 10, padding: "8px 12px", fontSize: 12.5, marginBottom: 10 }}>
            ⚠ Sales stopped loading: {statsErr} <button type="button" onClick={() => setStatsErr("")} style={{ marginLeft: 6, border: "none", background: "none", color: C.ink, fontWeight: 800, cursor: "pointer", textDecoration: "underline" }}>Try again</button>
          </div>}
          {ledgerErr && <div style={{ background: C.amberBg, color: C.amber, borderRadius: 10, padding: "8px 12px", fontSize: 12.5, marginBottom: 10 }}>
            ⚠ Fees stopped loading: {ledgerErr} <button type="button" onClick={() => setLedgerErr("")} style={{ marginLeft: 6, border: "none", background: "none", color: C.ink, fontWeight: 800, cursor: "pointer", textDecoration: "underline" }}>Try again</button>
          </div>}
          {q && <div style={{ ...small, marginBottom: 8 }}>{visible.length} match{visible.length === 1 ? "" : "es"} for “{q}” <button type="button" onClick={() => setQ("")} style={{ border: "none", background: "none", color: C.blue, cursor: "pointer", fontSize: 11.5 }}>clear</button></div>}

          {!visible.length && <div style={{ padding: 36, textAlign: "center", color: C.inkMid, fontSize: 14 }}>
            {undecided.length ? "Nothing with that suggestion." : work.length ? "All decided. 🎉 The team's list has the rest." : view === "expired" ? "Nothing expired to look at." : "Nothing ending without auto-renew."}
          </div>}
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {visible.slice(0, shown).map(j => <DecideRow key={j.row.id} j={j} nowMs={nowMs} fee={idx.fee} usdRate={usdRate} briefs={briefs} simReady={simReady}
              busy={renewing === j.row.id || going === j.row.id} lined={queued.includes(j.row.id)} opening={opening === j.row.id} loadPhotos={loadPhotos} salePct={salePct} storeFrom={storeFrom}
              onRenewNow={opts => listNow(j, opts)} onSend={p => sendToTeam(j, p)} onSkip={() => skip(j.row)} onSold={() => soldOnStore(j.row)} selling={selling === j.row.id} onFull={() => renew(j, "edit")} />)}
          </div>
          {more(true)}
        </>}

        {mode === "todo" && <>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
            {chip(job === "all", () => { setJob("all"); setShown(PAGE); }, `All · ${judged.length}`)}
            {(jobCount("shoot") > 0 || job === "shoot") && chip(job === "shoot", () => { setJob("shoot"); setShown(PAGE); }, `📷 Photos · ${jobCount("shoot")}`)}
            {(jobCount("dims") > 0 || job === "dims") && chip(job === "dims", () => { setJob("dims"); setShown(PAGE); }, `📐 Size · ${jobCount("dims")}`)}
            {(jobCount("link") > 0 || job === "link") && chip(job === "link", () => { setJob("link"); setShown(PAGE); }, `📦 Stock card · ${jobCount("link")}`)}
            <div style={{ flex: 1 }} />
            {search}
          </div>
          {!admin && forCheck.length > 0 && <div style={{ ...small, marginBottom: 10 }}>✓ {forCheck.length} sent to Manav, waiting for him.</div>}
          {!visible.length && <div style={{ padding: 36, textAlign: "center", color: C.inkMid, fontSize: 14 }}>{q ? "Nothing matches that search." : job !== "all" ? "No card needs that now." : "Nothing left to do. 🎉"}</div>}
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {visible.slice(0, shown).map(j => stepCard(j, "team"))}
          </div>
          {more(false)}
        </>}

        {mode === "check" && <>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 12 }}>
            <div style={{ fontSize: 17, fontWeight: 800, color: C.ink }}>{visible.length} ready for you</div>
            <div style={{ flex: 1 }} />
            {search}
          </div>
          {!visible.length && <div style={{ padding: 36, textAlign: "center", color: C.inkMid, fontSize: 14 }}>{q ? "Nothing matches that search." : "Nothing waiting for you. A card comes here when the team sends it back."}</div>}
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {visible.slice(0, shown).map(j => stepCard(j, "check"))}
          </div>
          {more(false)}
        </>}

        {mode === "done" && <>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10, alignItems: "center" }}>
            {chip(doneView === "renewed", () => setDoneView("renewed"), `Renewed · ${lists.renewed.length}`)}
            {chip(doneView === "skipped", () => setDoneView("skipped"), `Not renewed · ${lists.skipped.length}`)}
            <div style={{ flex: 1 }} />
            {search}
          </div>
          <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12 }}>
            {!lists[doneView].length && <div style={{ padding: 24, textAlign: "center", color: C.inkMid, fontSize: 13 }}>{doneView === "skipped" ? "Nothing left off." : "Nothing renewed from here yet."}</div>}
            {lists[doneView].filter(d => { const r = rowById.get(String(d.id)); return hits(unescape(d.title || r?.title || ""), d.id, r?.sku); }).map((d, i) => {
              const row = rowById.get(String(d.id));
              return (
                <div key={d.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "11px 14px", borderTop: i ? `1px solid ${C.border}` : "none" }}>
                  {row?.img ? <img src={row.img} alt="" style={{ width: 40, height: 40, borderRadius: 7, objectFit: "cover", flex: "none" }} /> : <div style={{ width: 40, height: 40, borderRadius: 7, background: C.card, flex: "none" }} />}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <a href={row?.url || `https://www.etsy.com/listing/${d.id}`} target="_blank" rel="noreferrer" style={{ fontSize: 13.5, fontWeight: 700, color: C.ink, textDecoration: "none", display: "block", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{unescape(d.title || row?.title || `Listing ${d.id}`)}</a>
                    <div style={small}>{doneView === "skipped" ? "Not renewed" : "Renewed"} {new Date(d.at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}{d.by ? ` by ${byName(d.by)}` : ""}{row ? ` · ${row.state === "expired" ? `ended ${when(row.ends)}` : `ends ${when(row.ends)}`}` : ""}</div>
                    {d.note && <div style={{ fontSize: 12, color: C.ink, marginTop: 2 }}>“{d.note}”</div>}
                    {doneView === "skipped" && d.sold && <div style={{ fontSize: 12, color: C.green, marginTop: 2 }}>✓ Sold: {d.soldUrl
                      ? <a href={d.soldUrl} target="_blank" rel="noreferrer" style={{ color: C.green }}>showing as Sold on eartheditions.co</a> : "showing as Sold on eartheditions.co"}</div>}
                  </div>
                  {doneView === "skipped" && admin && !d.sold && <SoldButton title="Shows the piece as Sold on eartheditions.co" label="Sold on EE" busy={selling === String(d.id)} disabled={!!selling}
                    onSold={() => soldOnStore(row || { id: String(d.id), title: d.title || "", state: "expired", url: `https://www.etsy.com/listing/${d.id}` })}
                    style={{ border: `1px solid ${C.border}`, background: C.surface, color: C.ink, borderRadius: 8, padding: "6px 12px", fontSize: 12, fontWeight: 700, cursor: selling ? "wait" : "pointer", whiteSpace: "nowrap" }} />}
                  {doneView === "skipped" && (admin || !d.sold) && <button type="button" disabled={!!selling} onClick={() => d.sold ? unsell(d) : unskip(d.id)}
                    title={d.sold ? "Takes Sold off eartheditions.co and puts the listing back in the queue" : "Puts the listing back in the queue"}
                    style={{ border: `1px solid ${C.border}`, background: C.surface, color: C.ink, borderRadius: 8, padding: "6px 12px", fontSize: 12, fontWeight: 700, cursor: selling ? "wait" : "pointer", whiteSpace: "nowrap" }}>
                    {d.sold && selling === String(d.id) ? "Putting it back…" : d.sold ? "Not sold: back to the queue" : "Back to the queue"}</button>}
                </div>
              );
            })}
          </div>
        </>}
      </>}
    </div>
  );
}

/* The numbers behind a suggestion: its dates, similar pieces that sold, and
   what it has earned against its fees. Shown under a DecideRow on request. */
function RowNumbers({ j, nowMs, fee, usdRate, briefs, simReady }) {
  const { row, st, e, sim, o, simIn, itemIn, v } = j;
  const phone = mob();
  const expired = row.state === "expired";
  const ageMs = nowMs - row.first * 1000;
  // A draft published days after it was made moves the date too; that isn't a renewal.
  const renewedBefore = row.renewed > row.first + 30 * 86400;
  const none = !st && v ? "—" : "…";   // no sales to read (a custom order, an empty card) vs still reading
  const sold = st && !st.error;
  const stat = (big, label, title, color) => (
    <div title={title} style={{ minWidth: 0 }}>
      <div style={{ fontFamily: serif, fontVariantNumeric: "lining-nums", fontSize: 19, color: color || C.ink, lineHeight: 1.1, whiteSpace: "nowrap" }}>{big}</div>
      <div style={{ fontSize: 10.5, color: C.inkFaint, marginTop: 1, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{label}</div>
    </div>
  );
  /* Sold for: what the ledger saw it sell for (after coupons and refunds)
     when it covers the listing's whole life; else the lifetime list prices. */
  const revenue = e?.covered ? e.revenue : sold ? st.revenue : null;
  const since = e && !e.covered ? ` since ${monthOf(e.since)}` : "";
  const months = d => d >= 45 ? `${Math.round(d / 30.4)} months` : `${Math.round(d)} days`;
  const p = e?.parts;
  return (
    <div style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${C.border}` }}>
      <div style={{ display: "flex", gap: 14, flexDirection: phone ? "column" : "row", alignItems: phone ? "stretch" : "center" }}>
      <div style={{ display: "flex", gap: 12, flex: 1, minWidth: 0 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 3 }}>
            {expired ? `Ended ${ago(nowMs - row.ends * 1000)}` : row.ends * 1000 - nowMs < DAY ? "Ends today" : `Ends in ${span(row.ends * 1000 - nowMs)}`}
            {` · ${inr(row.price)}${row.variations ? " and up" : ""} · ${row.qty} left`}
            {renewedBefore ? ` · last renewed ${when(row.renewed)}` : ""}
            {` · ♥ ${row.favs}${expired ? "" : ` · ${row.views ?? "—"} views`}`}
            {e?.covered && e.terms ? ` · on sale ${months(e.liveDays)} of ${months(e.spanDays)}` : ""}
            {e && !e.covered ? ` · fees counted${since} — listed before that` : ""}
          </div>
          {sim ? (
            <div style={{ marginTop: 5 }}>
              <div title={sim.tier === "band" ? "Same stone and shape, listed within 40% of this one's price, sold in the last 12 months"
                  : sim.tier === "shape" ? "Same stone and shape, at any price — none near this one's price sold in the last 12 months"
                  : sim.tier === "stone" ? `Nothing ${sim.shape ? `shaped as a ${sim.shape.toLowerCase()}` : "of this shape"} sold — the same stone in any shape` : ""}
                style={{ fontSize: 11.5, color: sim.units ? C.inkMid : C.inkFaint, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {sim.units ? <>🔎 Similar sold: <b style={{ color: C.ink }}>{sim.units}</b> {sim.label} in 12 months · {inr(sim.avg)} avg · last {ago(nowMs - sim.last * 1000)}
                  {simIn.length ? ` · sold in their ${Math.min(...simIn) === Math.max(...simIn) ? ord(simIn[0]) : `${ord(Math.min(...simIn))}–${ord(Math.max(...simIn))}`} term` : ""}</>
                  : `🔎 Nothing like it (${titleCase(sim.stone)}${sim.shape ? ` · ${sim.shape}` : ""}) sold in the last 12 months`}
              </div>
              {sim.items.length > 0 && <div style={{ display: "flex", gap: 10, marginTop: 5, flexWrap: "wrap" }}>
                {sim.items.map(x => {
                  const b = briefs?.[x.lid];
                  return (
                    <a key={x.lid} href={`https://www.etsy.com/listing/${x.lid}`} target="_blank" rel="noreferrer"
                      title={`${x.title || b?.title || ""} · listed at ${inr(x.unit)}, sold for ${inr(x.paid)} on ${when(x.ts)}`}
                      style={{ display: "flex", gap: 6, alignItems: "center", textDecoration: "none", maxWidth: 168, minWidth: 0 }}>
                      {b?.img ? <img src={b.img} alt="" style={{ width: 30, height: 30, borderRadius: 6, objectFit: "cover", flex: "none" }} />
                        : <span style={{ width: 30, height: 30, borderRadius: 6, background: C.card, flex: "none" }} />}
                      <span style={{ minWidth: 0, lineHeight: 1.25 }}>
                        <span style={{ display: "block", fontSize: 10.5, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{x.title || b?.title || "Listing"}</span>
                        <span style={{ display: "block", fontSize: 10.5, color: C.inkFaint, whiteSpace: "nowrap" }}>{inrK(x.paid)} · {ago(nowMs - x.ts * 1000)}{itemIn[x.lid] ? ` · ${ord(itemIn[x.lid])} term` : ""}</span>
                      </span>
                    </a>
                  );
                })}
              </div>}
            </div>
          ) : !simReady && !customOrder(row.title) ? <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 5 }}>🔎 Looking for similar pieces that sold…</div> : null}
          {o?.tried > 0 && st && !st.error && !st.units && (
            <div title={`Across the shop, every renewal made after ${o.t}${o.t === 4 ? " or more" : ""} terms without a sale, and whether the piece sold in the term it bought`}
              style={{ fontSize: 11.5, color: C.inkMid, marginTop: 4, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              📈 {oddsSaid(o)}: {o.sold} of {o.tried}{o.tried < 20 ? " — too few to go by yet" : ""}
            </div>
          )}
        </div>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px 10px", width: phone ? "100%" : 372, flex: "none" }}>
        {stat(span(ageMs), "since first listed", `First listed ${when(row.first)}`)}
        {stat(sold ? st.units : none, sold ? `sold · ${st.u365} this yr` : "sold",
          sold ? `${st.orders} order${st.orders === 1 ? "" : "s"} · ${st.u120} in the last four months, ${st.u365} in the last year${st.last ? ` · last sold ${when(st.last)}` : ""}` : "")}
        {stat(revenue != null ? inrK(revenue) : none, usdRate && revenue ? `sold for · ${usd(revenue, usdRate)}` : "sold for",
          revenue == null ? "" : e?.covered ? `${inr(revenue)}${usdRate ? ` (${usd(revenue, usdRate)})` : ""} — what its orders came to after coupons and refunds, cancelled ones out`
            : `${inr(revenue)}${usdRate ? ` (${usd(revenue, usdRate)})` : ""} at its listed prices, over its life`)}
        {stat(sold ? (st.last ? span(nowMs - st.last * 1000) : "never") : none, st?.last ? "since last sale" : "last sale", st?.last ? when(st.last) : "")}
        {stat(e ? `${e.renewals}×` : "…", "renewed",
          e ? [`${e.n.x} when it expired`, `${e.n.s} after a sale (Etsy renews a listing with more in stock each time one sells)`, e.n.r ? `${e.n.r} other` : "",
            e.n.l ? `listed ${e.n.l === 1 ? "once" : `${e.n.l} times`}` : e.covered ? "" : `first listed before ${monthOf(e.since)}`, e.n.p ? `${e.n.p} private listing` : ""].filter(Boolean).join(" · ") + ` — ${inr(e.listing)} in listing fees${since}` : "Reading Etsy's fee ledger…")}
        {stat(e ? inrK(e.spent) : "…", "Etsy fees",
          e ? `${inr(e.spent)}${usdRate ? ` (${usd(e.spent, usdRate)})` : ""}: listing and renewals ${inr(e.listing)} · transaction ${inr(p.transaction)} · processing ${inr(p.processing)} · shipping fee ${inr(p.shipping)} · offsite ads ${inr(p.offsite)}${p.other ? ` · other ${inr(p.other)}` : ""}. An order's own fees are split by this item's share of it. Etsy Ads aren't here — they're bought for the whole shop.` : "Reading Etsy's fee ledger…")}
        {stat(e ? inrK(e.net) : "…", usdRate && e ? `net · ${usd(e.net, usdRate)}` : "net after fees",
          e ? `${inr(e.revenue)} sold for${since} − ${inr(e.spent)} Etsy fees = ${inr(e.net)}. The stone's own cost isn't taken off.` : "", e ? (e.net > 0 ? C.green : e.net < 0 ? C.red : C.ink) : undefined)}
        {stat(e && e.perTerm != null ? inrK(e.perTerm) : e ? "—" : "…", `per ${inr(fee)} term`,
          e && e.perTerm != null ? `What each listing or renewal fee (${inr(fee)} — $0.20 — for four months on the shop) has brought back after Etsy's fees: ${inr(e.net)} over ${plural(e.terms, "term")}${since}` : e ? `No listing or renewal fee${since} to measure against` : "", e?.perTerm != null ? (e.perTerm >= 20 * fee ? C.green : e.perTerm <= 0 ? C.red : C.ink) : undefined)}
      </div>
      </div>
    </div>
  );
}

// Photos, video or both; a plan saved before the choice existed means both.
/* Has its size written down anywhere: the dimension fields, or the title or
   description ("Dimensions: 7 x 3 x 7 inches", "40-50 mm", "80x50x40 mm"). */
const DIMS_RE = /\d+(?:\.\d+)?\s*[x×]\s*\d+(?:\.\d+)?|dimensions?\s*[:\-]?\s*\d|\d+(?:\.\d+)?\s*(?:-\s*\d+(?:\.\d+)?\s*)?(?:mm|cm|inch(?:es)?|in\b|")/i;
const textHasDims = (...t) => t.some(x => DIMS_RE.test(unescape(String(x || ""))));
const shootWhat = p => p.shootPhoto === false ? "video" : p.shootVideo === false ? "photos" : "photos and video";
// The plans are saved under the login's name; Manav's login is "Admin".
const byName = n => !n || n === "Admin" ? "Manav" : n;
/* The reshoot and the size, done on the card: new photos and the video go
   straight onto the Etsy listing, the measured size into its dimension fields
   (and the description, when that gives none). Each is noted on the remark. */
// `part`: "photos" or "dims" shows that box alone (a step of its own); neither shows both.
function TaskTools({ plan, repeat, who, showToast, onUpload, onDims, onPatch, part = "" }) {
  const phone = mob();
  const [photos, setPhotos] = useState([]);
  const [video, setVideo] = useState(null);
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [dm, setDm] = useState({ length: "", width: "", height: "", lengthTo: "", widthTo: "", heightTo: "", unit: "mm" });
  // An exact piece has one size; a repeatable (more than one in stock) a range.
  const [range, setRange] = useState(!!repeat);
  const wantPhotos = plan.reshoot && plan.shootPhoto !== false, wantVideo = plan.reshoot && plan.shootVideo !== false;
  const box = { background: C.card, borderRadius: 10, padding: "10px 12px", marginTop: 8, fontSize: 13 };
  const go = { padding: "8px 14px", borderRadius: 9, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 13, cursor: busy ? "wait" : "pointer" };
  const pick = { display: "inline-flex", alignItems: "center", gap: 6, padding: "8px 12px", borderRadius: 9, border: `1px solid ${C.border}`, background: C.surface, fontWeight: 700, fontSize: 13, cursor: "pointer" };
  const inp = { width: "100%", minWidth: 0, boxSizing: "border-box", padding: "9px 8px", borderRadius: 8, border: `1px solid ${C.border}`, fontSize: 16, background: C.surface, color: C.ink };
  const send = async () => {
    setErr(""); setBusy("Starting…");
    try {
      await onUpload({ photos, video, replace }, setBusy);
      const at = new Date().toISOString();
      await onPatch({ ...(photos.length ? { newPhotos: (plan.newPhotos || 0) + photos.length, photosAt: at } : {}), ...(video ? { newVideo: true, videoAt: at } : {}), shotBy: who });
      showToast?.(`✓ On Etsy: ${[photos.length && `${photos.length} photo${photos.length > 1 ? "s" : ""}`, video && "the video"].filter(Boolean).join(" and ")}`);
      setPhotos([]); setVideo(null);
    } catch (e) { setErr(e.message); }
    setBusy("");
  };
  const saveDims = async () => {
    setErr(""); setBusy("Saving the size…");
    try {
      const d = await onDims({ ...dm, range });
      await onPatch({ dimsSet: d.text, dimsBy: who, dimsAt: new Date().toISOString() });
      showToast?.(`✓ Size on Etsy: ${d.text}${d.description ? " (added to the description too)" : ""}`);
    } catch (e) { setErr(e.message); }
    setBusy("");
  };
  return (
    <div onClick={e => e.stopPropagation()}>
      {(wantPhotos || wantVideo) && part !== "dims" && <div style={box}>
        <div style={{ fontWeight: 800, marginBottom: 6 }}>☀️ New {shootWhat(plan)}
          {(plan.newPhotos || plan.newVideo) && <span style={{ fontWeight: 600, color: C.green || C.blue }}> · ✓ {[plan.newPhotos && `${plan.newPhotos} photo${plan.newPhotos > 1 ? "s" : ""}`, plan.newVideo && "video"].filter(Boolean).join(" + ")} up</span>}</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {wantPhotos && <label style={pick}>📷 {photos.length ? `${photos.length} photo${photos.length > 1 ? "s" : ""}` : "Add photos"}
            <input type="file" accept="image/*" multiple hidden onChange={e => setPhotos([...e.target.files].slice(0, 10))} /></label>}
          {wantVideo && <label style={pick}>🎬 {video ? "Video picked" : "Add video"}
            <input type="file" accept="video/mp4,video/quicktime,video/*" hidden onChange={e => setVideo(e.target.files[0] || null)} /></label>}
          {photos.length > 0 && <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12.5, cursor: "pointer" }}>
            <input type="checkbox" checked={replace} onChange={e => setReplace(e.target.checked)} /> Take the old photos off</label>}
          {(photos.length > 0 || video) && <button type="button" disabled={!!busy} onClick={send} style={go}>{busy || "Put on Etsy"}</button>}
        </div>
        {photos.length > 0 && <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 5 }}>The new photos go first, in the order picked.{video ? " The video replaces the old one." : ""}</div>}
      </div>}
      {plan.dims && part !== "photos" && <div style={box}>
        <div style={{ fontWeight: 800, marginBottom: 6 }}>📐 Size{plan.dimsSet && <span style={{ fontWeight: 600, color: C.green || C.blue }}> · ✓ {plan.dimsSet} on Etsy</span>}</div>
        <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
          {[[false, "Exact piece"], [true, "Repeatable · from–to"]].map(([v, t]) => <button key={t} type="button" onClick={() => setRange(v)}
            style={{ padding: "5px 10px", borderRadius: 99, fontSize: 12, fontWeight: 700, cursor: "pointer", border: `1px solid ${range === v ? C.ink : C.border}`, background: range === v ? C.ink : C.surface, color: range === v ? "#FAF0DC" : C.ink }}>{t}</button>)}
        </div>
        {/* One box per measure, named above it; a repeatable gets a second row for its biggest piece. */}
        <div style={{ display: "grid", gridTemplateColumns: `${range ? "auto " : ""}repeat(3, minmax(0, 96px)) auto`, gap: "5px 8px", alignItems: "center", justifyContent: "start" }}>
          {range && <span />}
          {["Length", "Width", "Height"].map(t => <span key={t} style={{ fontSize: 11.5, fontWeight: 700, color: C.inkMid }}>{t}</span>)}
          <span />
          {range && <span style={{ fontSize: 12, color: C.inkMid }}>Smallest</span>}
          {["length", "width", "height"].map(k => <input key={k} style={inp} inputMode="decimal" placeholder="0" value={dm[k]} onChange={e => setDm(x => ({ ...x, [k]: e.target.value.replace(/[^\d.]/g, "") }))} />)}
          <select value={dm.unit} onChange={e => setDm(x => ({ ...x, unit: e.target.value }))} style={{ ...inp, width: "auto" }}>
            <option value="mm">mm</option><option value="cm">cm</option><option value="in">in</option></select>
          {range && <>
            <span style={{ fontSize: 12, color: C.inkMid }}>Biggest</span>
            {["length", "width", "height"].map(k => <input key={k} style={inp} inputMode="decimal" placeholder="0" value={dm[k + "To"]} onChange={e => setDm(x => ({ ...x, [k + "To"]: e.target.value.replace(/[^\d.]/g, "") }))} />)}
            <span />
          </>}
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 10, flexWrap: "wrap" }}>
          <button type="button" disabled={!!busy || !(+dm.length > 0 && +dm.width > 0)} onClick={saveDims} style={{ ...go, padding: "10px 18px", opacity: +dm.length > 0 && +dm.width > 0 ? 1 : 0.4 }}>{busy === "Saving the size…" ? busy : "Save size"}</button>
          <span style={{ fontSize: 12, color: C.inkFaint }}>Length and width are needed. It goes onto the Etsy listing.</span>
        </div>
      </div>}
      {err && <div style={{ marginTop: 6, color: C.red, fontSize: 12.5 }}>⚠ {err}</div>}
    </div>
  );
}

const stockPic = s => s?.photo || s?.photoUrl || s?.imageUrl || s?.image || s?.thumbnailUrl || (Array.isArray(s?.photos) ? s.photos.find(Boolean) : "") || "";
/* Where Manav wants the piece on sale. Etsy is this queue's own; the others
   are the same places the listing steps publish to. At least one stays on. */
/* A change to a card, put onto the saved copy. `mine` is the card as this
   screen read it, `theirs` the saved one now: whatever differs in theirs was
   changed by someone else since, and is kept; the change goes on top. */
export const mergePlan = (mine, theirs, change) => ({ ...mine,
  ...Object.fromEntries(Object.entries(theirs || {}).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(mine?.[k]))), ...change });

/* "Sold" puts a Sold mark on the public site, so it takes two taps: the first
   arms the button and says so, the second does it. It lets go by itself after
   a few seconds, so a stray tap does nothing. */
function SoldButton({ onSold, busy, disabled, style, title, label = "Sold", sure = "Sure? Tap again", doing = "Marking…" }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 5000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button type="button" disabled={disabled || busy} title={title}
      onClick={() => { if (armed) { setArmed(false); onSold(); } else setArmed(true); }}
      style={{ ...style, ...(armed ? { background: C.amberBg, color: C.amber, borderColor: C.amber, fontWeight: 800 } : {}) }}>
      {busy ? doing : armed ? sure : label}</button>
  );
}

/* One piece goes on one Etsy shop. Renewing keeps it on this one, so the
   other shop isn't offered as a place to add it (moving a piece across is
   done in the full listing). */
const PICKABLE = CHANNELS.filter(c => c.key !== "etsy_ee");
function ChannelChips({ value, onChange, erp }) {
  const on = new Set(value);
  const flip = k => {
    const next = PICKABLE.map(c => c.key).filter(x => (x === k ? !on.has(x) : on.has(x)));
    if (next.length) onChange(next);
  };
  return (
    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
      {PICKABLE.map(c => {
        const live = c.key !== "etsy" && erp?.platforms?.[c.key]?.status === "active";
        return (
          <button key={c.key} type="button" onClick={() => flip(c.key)}
            style={{ padding: "7px 11px", borderRadius: 10, fontSize: 13, fontWeight: 700, cursor: "pointer", border: `1.5px solid ${on.has(c.key) ? C.ink : C.border}`, background: on.has(c.key) ? C.card : C.surface, color: C.ink }}>
            {on.has(c.key) ? "☑" : "☐"} {c.label}{live ? " · live now" : ""}</button>
        );
      })}
    </div>
  );
}

const STOCK_UNITS = ["pcs", "kg", "gm", "ct"];
const unitWord = u => PCS.includes(String(u || "").toLowerCase()) ? "How many pieces?" : /^(kg|gm|g)$/i.test(u || "") ? "Weight" : /^ct$/i.test(u || "") ? "Carats" : "Amount";
const cardLine = s => [s.location ? `📍 ${s.location}` : "no box", [+s.qty > 0 && `${s.qty} ${s.unit || ""}`.trim(), +s.qty2 > 0 && `${s.qty2} ${s.unit2 || ""}`.trim()].filter(Boolean).join(" / ") || "none left", s.sku].filter(Boolean).join(" · ");

/* The stock step. The card the listing is tied to, and three ways to put it
   right: edit it (above all its count: that number is what the shops sell
   from, and it goes down as stock is taken out), pick a different card, or
   make a new one. With no card yet it opens on the cards whose stone the
   title names. */
function StockStep({ row, card, stock, vocab, okId, onLink, onSave, onConfirm }) {
  const phone = mob();
  const [view, setView] = useState(card ? "card" : "pick");   // card | pick | edit | new
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState("");
  const [f, setF] = useState(null);
  useEffect(() => { setView(card ? "card" : "pick"); setF(null); setQ(""); }, [card?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const list = useMemo(() => {
    const cards = (stock || []).filter(s => s?.id && s.id !== card?.id);
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length) {
      const hay = s => [s.sku, s.material || s.name, s.shape, s.size, s.origin, s.location].filter(Boolean).join(" ").toLowerCase();
      return cards.filter(s => (h => terms.every(t => h.includes(t)))(hay(s))).slice(0, 8);
    }
    const title = ` ${unescape(row.title).toLowerCase()} `, sku = String(row.sku || "").trim().toLowerCase();
    return cards.map(s => {
      const mat = String(s.material || s.name || "").trim().toLowerCase(), shape = String(ERP_SHAPE[s.shape] || s.shape || "").trim().toLowerCase();
      let n = 0;
      if (sku && String(s.sku || "").trim().toLowerCase() === sku) n += 10;
      if (mat.length >= 4 && title.includes(mat)) n += 4;
      if (n && shape && title.includes(shape)) n += 2;
      if (n && (+s.qty > 0 || +s.qty2 > 0)) n += 1;   // one with something left, before an empty card
      return { s, n };
    }).filter(x => x.n >= 4).sort((a, b) => b.n - a.n).slice(0, 5).map(x => x.s);
  }, [q, stock, row.id, card?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const names = useMemo(() => ({
    material: [...new Set((stock || []).map(s => String(s?.material || "").trim()).filter(Boolean))].sort(),
    shape: [...new Set((stock || []).map(s => String(s?.shape || "").trim()).filter(Boolean))].sort(),
    location: [...new Set((stock || []).map(s => String(s?.location || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
  }), [stock]);
  const pick = async s => { setBusy(s.id); try { await onLink(s); } catch { /* the toast says why */ } setBusy(""); };
  const startEdit = () => {
    setF({ material: card.material || card.name || "", shape: card.shape || "", qty: String(card.qty ?? ""), unit: card.unit || "pcs", qty2: String(card.qty2 ?? ""), unit2: card.unit2 || "kg", location: card.location || "" });
    setView("edit");
  };
  const startNew = () => {
    // The stone and shape the title names, when stock knows the stone; otherwise typed.
    const p = pieceOf(row.title, null, vocab || []);
    const stone = (vocab || []).includes(p.stone) ? p.stone.replace(/\b[a-z]/g, c => c.toUpperCase()) : "";
    setF({ material: stone, shape: p.shape || "", qty: String(+row.qty > 0 ? row.qty : 1), unit: "pcs", qty2: "", unit2: "kg", location: "" });
    setView("new");
  };
  const save = async () => {
    if (!String(f.material || "").trim() || busy) return;
    setBusy("save");
    try { await onSave(f, view === "edit" ? card.id : ""); setView("card"); setF(null); } catch { /* the toast says why */ }
    setBusy("");
  };
  const confirm = async () => { setBusy("ok"); try { await onConfirm(card); } catch { /* the toast says why */ } setBusy(""); };
  const wrap = { background: C.card, borderRadius: 10, padding: "10px 12px", marginTop: 8 };
  const btn = primary => ({ padding: "9px 13px", borderRadius: 9, fontSize: 13, fontWeight: 800, cursor: busy ? "wait" : "pointer", flex: phone ? "1 1 46%" : "none",
    border: primary ? "1px solid transparent" : `1px solid ${C.border}`, background: primary ? C.ink : C.surface, color: primary ? "#FAF0DC" : C.ink });
  const inp = { ...FI(), width: "100%", fontSize: 16, boxSizing: "border-box" };
  const lab = { display: "block", fontSize: 11.5, fontWeight: 700, color: C.inkMid, marginBottom: 3 };
  const cardRow = (s, right) => {
    const pic = stockPic(s);
    return (
      <span style={{ display: "flex", alignItems: "center", gap: 10, textAlign: "left", width: "100%" }}>
        {pic ? <img src={pic} alt="" style={{ width: 46, height: 46, borderRadius: 8, objectFit: "cover", flex: "none" }} /> : <span style={{ width: 46, height: 46, borderRadius: 8, background: C.card, flex: "none" }} />}
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: "block", fontSize: 14, fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{[s.material || s.name, s.shape, s.size].filter(Boolean).join(" · ")}</span>
          <span style={{ display: "block", fontSize: 12, color: C.inkMid, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{cardLine(s)}</span>
        </span>
        {right}
      </span>
    );
  };

  if ((view === "edit" || view === "new") && f) {
    const set = patch => setF(x => ({ ...x, ...patch }));
    const amount = (qk, uk) => (
      <div>
        <label style={lab}>{unitWord(f[uk])}</label>
        <div style={{ display: "flex", gap: 6 }}>
          <input style={{ ...inp, flex: 1, minWidth: 0 }} inputMode="decimal" placeholder="0" value={f[qk]} onChange={e => set({ [qk]: e.target.value.replace(/[^\d.]/g, "") })} />
          <select value={f[uk]} onChange={e => set({ [uk]: e.target.value })} style={{ ...inp, width: "auto", flex: "none" }}>
            {[...new Set([...STOCK_UNITS, f[uk]].filter(Boolean))].map(u => <option key={u} value={u}>{u}</option>)}</select>
        </div>
      </div>
    );
    return (
      <div style={wrap}>
        <div style={{ fontSize: 13, fontWeight: 800, marginBottom: 8 }}>{view === "edit" ? "Edit its stock card" : "New stock card for this piece"}</div>
        <div style={{ display: "grid", gridTemplateColumns: phone ? "1fr" : "1fr 1fr", gap: 10 }}>
          <div><label style={lab}>Stone</label><input style={inp} list={`stones-${row.id}`} value={f.material} onChange={e => set({ material: e.target.value })} placeholder="Clear Quartz" autoFocus={view === "new"} /></div>
          <div><label style={lab}>Shape</label><input style={inp} list={`shapes-${row.id}`} value={f.shape} onChange={e => set({ shape: e.target.value })} placeholder="Sphere, Point, Pendant…" /></div>
          {amount("qty", "unit")}
          {amount("qty2", "unit2")}
          <div><label style={lab}>Box or shelf it is in</label><input style={inp} list={`boxes-${row.id}`} value={f.location} onChange={e => set({ location: e.target.value })} placeholder="STK05" /></div>
        </div>
        <datalist id={`stones-${row.id}`}>{names.material.map(n => <option key={n} value={n} />)}</datalist>
        <datalist id={`shapes-${row.id}`}>{names.shape.map(n => <option key={n} value={n} />)}</datalist>
        <datalist id={`boxes-${row.id}`}>{names.location.map(n => <option key={n} value={n} />)}</datalist>
        <div style={{ fontSize: 12, color: C.inkMid, marginTop: 8, lineHeight: 1.45 }}>Count what is really there. This number is what the shops sell from, and it goes down as stock is taken out.</div>
        <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
          <button type="button" onClick={save} disabled={!!busy || !String(f.material || "").trim()} style={{ ...btn(true), opacity: String(f.material || "").trim() ? 1 : 0.4 }}>{busy === "save" ? "Saving…" : view === "edit" ? "Save card" : "Make card and link it"}</button>
          <button type="button" onClick={() => { setView(card ? "card" : "pick"); setF(null); }} disabled={!!busy} style={btn(false)}>Cancel</button>
        </div>
      </div>
    );
  }

  if (view === "card" && card) return (
    <div style={wrap}>
      <div style={{ fontSize: 13, fontWeight: 800, marginBottom: 8 }}>{okId === card.id ? "✓ Its stock card" : "Is this its stock card?"}</div>
      <div style={{ padding: "8px 10px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface }}>{cardRow(card, null)}</div>
      <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
        {okId !== card.id && <button type="button" onClick={confirm} disabled={!!busy} style={btn(true)}>{busy === "ok" ? "Saving…" : "✓ Yes, all correct"}</button>}
        <button type="button" onClick={startEdit} disabled={!!busy} style={btn(false)}>✏️ Edit this card</button>
        <button type="button" onClick={() => setView("pick")} disabled={!!busy} style={btn(false)}>🔁 Pick another card</button>
        <button type="button" onClick={startNew} disabled={!!busy} style={btn(false)}>＋ Make a new card</button>
      </div>
    </div>
  );

  return (
    <div style={wrap}>
      <div style={{ fontSize: 13, fontWeight: 800, marginBottom: 8 }}>{q ? "Found in stock" : list.length ? "Is it one of these? Tap it." : "No stock card names this stone. Search for it:"}</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {list.map(s => (
          <button key={s.id} type="button" disabled={!!busy} onClick={() => pick(s)}
            style={{ padding: "8px 10px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, cursor: busy ? "wait" : "pointer" }}>
            {cardRow(s, <span style={{ flex: "none", fontSize: 12.5, fontWeight: 800, color: C.blue }}>{busy === s.id ? "Linking…" : "This one"}</span>)}
          </button>
        ))}
        {q && !list.length && <div style={{ fontSize: 12.5, color: C.inkMid }}>Nothing in stock matches “{q}”.</div>}
      </div>
      <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search stock: stone, box, SKU…"
        style={{ ...FI(), width: "100%", marginTop: 8, fontSize: 16, boxSizing: "border-box" }} />
      <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
        <button type="button" onClick={startNew} disabled={!!busy} style={btn(false)}>＋ Not in stock: make a new card</button>
        {card && <button type="button" onClick={() => setView("card")} disabled={!!busy} style={btn(false)}>‹ Keep the card it has</button>}
      </div>
    </div>
  );
}

/* One of Manav's plans as a card, used at two stages.
   "team": his comment first, the piece and its box, then numbered steps, one
   open at a time, each with the one box it needs (the stock card, the size,
   the photos). The last step sends it back to Manav. The team never renews.
   "check": the same card back with Manav. The steps show what was done, the
   listing's photos as they are now on Etsy, where it goes live and how many,
   and one button that renews it (or opens the listing steps when it goes to
   more places than Etsy). Not right: back to the team with a line saying why. */
function StepCard({ j, admin, stage = "team", focus = "", stock, vocab, busy, lined, opening, onRenewNow, salePct, storeFrom, onFull, onLink, onSaveStock, onConfirmStock, onProblem, onHandBack, onSendBack, onSkip, onSold, selling, loadPhotos, who, showToast, onUpload, onDims, onPatch }) {
  const { row, card, plan, erp } = j;
  const phone = mob();
  const expired = row.state === "expired";
  const check = stage === "check";
  const steps = teamSteps(plan, card);
  const nDone = steps.filter(s => s.done).length;
  const last = check ? "live" : "back";
  const next = check ? "live" : (focus && steps.find(s => s.key === focus && !s.done)?.key) || steps.find(s => !s.done)?.key || last;
  const [picked, setPicked] = useState(null);   // a step tapped open; otherwise the first one not done
  const [prob, setProb] = useState(null);       // the problem being typed; null when the box is shut
  const [back, setBack] = useState(null);       // Manav's "not right yet" being typed
  const [sending, setSending] = useState(false);
  const sendProb = () => { const t = String(prob || "").trim(); if (t) onProblem(t); setProb(null); };
  const sendBack = () => { const t = String(back || "").trim(); if (t) onSendBack(t); setBack(null); };
  const hand = async () => { if (sending) return; setSending(true); try { await onHandBack(); } catch { /* the toast says why */ } setSending(false); };
  useEffect(() => { setPicked(null); }, [nDone, focus, stage]);   // a step finished: on to the next
  const open = picked || next;
  const ready = nDone === steps.length;
  const pad = phone ? 0 : 36;
  // Manav's check: where it goes, how many, and the photos as they stand on Etsy.
  const chans = channelsOf(plan);
  const [pics, setPics] = useState(null);
  useEffect(() => {
    if (!check || !loadPhotos) return;
    let live = true;
    loadPhotos(row).then(l => { if (live) setPics(l || []); }).catch(() => { if (live) setPics([]); });
    return () => { live = false; };
  }, [check, row.id, plan.newPhotos, plan.newVideo]); // eslint-disable-line react-hooks/exhaustive-deps
  const head = (n, key, title, done, said) => {
    const on = open === key;
    return (
      <button type="button" onClick={() => setPicked(on && key !== next ? null : key)}
        style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left", border: "none", background: "none", padding: "7px 0", cursor: "pointer", color: C.ink }}>
        <span style={{ flex: "none", width: 26, height: 26, borderRadius: 13, display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 800,
          background: done ? C.green : on ? C.ink : C.card, color: done || on ? "#fff" : C.inkMid }}>{done ? "✓" : n}</span>
        <span style={{ fontSize: 14.5, fontWeight: on ? 800 : 600, color: done && !on ? C.inkMid : C.ink, flex: 1, minWidth: 0 }}>{title}</span>
        {said && <span style={{ fontSize: 12, color: done ? C.green : C.inkFaint, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: "45%" }}>{said}</span>}
      </button>
    );
  };
  const big = { padding: "13px 22px", borderRadius: 10, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 15, cursor: busy || opening || sending ? "wait" : "pointer", width: phone ? "100%" : "auto" };
  const plain = { padding: "10px 16px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 800, fontSize: 13.5, cursor: "pointer", width: phone ? "100%" : "auto" };
  const link = { border: "none", background: "none", padding: 0, color: C.inkMid, fontSize: 12, cursor: "pointer", textDecoration: "underline" };
  const label = { fontSize: 12, fontWeight: 800, color: C.inkMid, marginBottom: 5 };
  const places = chans.map(channelName).join(" + ");
  return (
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderLeft: `4px solid ${plan.problem ? C.amber : check ? C.green : C.blue}`, borderRadius: 12, padding: phone ? 12 : 16 }}>
      {plan.problem && <div style={{ background: C.amberBg, color: C.ink, borderRadius: 10, padding: "9px 12px", fontSize: 14, marginBottom: 10, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <span style={{ flex: 1, minWidth: 180 }}>⚠ <b>{byName(plan.problemBy)}:</b> {plan.problem}</span>
        <button type="button" onClick={() => onPatch({ problem: "" })} style={{ border: `1px solid ${C.border}`, background: C.surface, color: C.ink, borderRadius: 8, padding: "5px 10px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>Sorted</button>
      </div>}
      {plan.note && <div style={{ background: C.blueBg, color: C.ink, borderRadius: 10, padding: "9px 12px", fontSize: 15, lineHeight: 1.45, marginBottom: plan.back && !check ? 6 : 12 }}>💬 <b>{byName(plan.by)}:</b> {plan.note}</div>}
      {plan.back && !check && <div style={{ background: C.amberBg, color: C.ink, borderRadius: 10, padding: "9px 12px", fontSize: 15, lineHeight: 1.45, marginBottom: 12 }}>↩ <b>{byName(plan.backBy)} sent it back:</b> {plan.back}</div>}
      <div style={{ display: "flex", gap: 12, marginBottom: 8 }}>
        <a href={row.url} target="_blank" rel="noreferrer" style={{ flex: "none" }}>
          {row.img ? <img src={row.img} alt="" style={{ width: 84, height: 84, borderRadius: 9, objectFit: "cover", display: "block" }} />
            : <div style={{ width: 84, height: 84, borderRadius: 9, background: C.card }} />}
        </a>
        <div style={{ minWidth: 0, flex: 1 }}>
          <a href={row.url} target="_blank" rel="noreferrer" style={{ fontSize: 15, fontWeight: 800, color: C.ink, textDecoration: "none", lineHeight: 1.3,
            display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{unescape(row.title)}</a>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 6 }}>
            <span style={{ background: card?.location ? C.ink : C.amberBg, color: card?.location ? "#FAF0DC" : C.amber, borderRadius: 8, padding: "3px 10px", fontSize: 13, fontWeight: 800, whiteSpace: "nowrap" }}>
              {card?.location ? `📍 ${card.location}` : card ? "No box on its card" : "No stock card yet"}</span>
            <span style={{ fontSize: 12.5, color: C.inkMid }}>{[card && (card.sku || card.material), inr(row.price)].filter(Boolean).join(" · ")}</span>
            <span style={{ fontSize: 12.5, color: check ? C.green : C.inkFaint, fontWeight: check ? 700 : 400 }}>
              {check ? (!teamWork(plan) ? "Nothing for the team" : plan.readyBy && plan.readyBy !== plan.by ? `✓ ${byName(plan.readyBy)} finished it` : "Moved here before the team finished")
                : ready ? (admin ? "Every step done" : "Ready to send") : `Step ${nDone + 1} of ${steps.length + 1}`}</span>
          </div>
        </div>
      </div>

      {steps.map((st, n) => (
        <div key={st.key} style={{ borderTop: `1px solid ${C.border}` }}>
          {head(n + 1, st.key, st.title, st.done, st.said)}
          {open === st.key && <div style={{ padding: `0 0 10px ${pad}px` }}>
            {st.key === "link" && <StockStep row={row} card={card} stock={stock} vocab={vocab} okId={plan.stockOk || ""} onLink={onLink} onSave={onSaveStock} onConfirm={onConfirmStock} />}
            {st.key === "dims" && <TaskTools part="dims" plan={plan} repeat={+row.qty > 1} who={who} showToast={showToast} onUpload={onUpload} onDims={onDims} onPatch={onPatch} />}
            {st.key === "shoot" && <TaskTools part="photos" plan={plan} repeat={+row.qty > 1} who={who} showToast={showToast} onUpload={onUpload} onDims={onDims} onPatch={onPatch} />}
          </div>}
        </div>
      ))}

      {!check && <div style={{ borderTop: `1px solid ${C.border}` }}>
        {head(steps.length + 1, "back", admin ? "Then it comes back to you" : "Send it to Manav to check", false, "")}
        {open === "back" && <div style={{ padding: `2px 0 6px ${pad}px` }}>
          {admin ? <>
            <div style={{ fontSize: 13, color: C.inkMid, marginBottom: 8 }}>{ready ? "Every step is done." : "The team is still on it."} You renew it in step 3.</div>
            <button type="button" disabled={sending} onClick={hand} style={plain}>{sending ? "Moving…" : ready ? "Move it to step 3" : "Don't wait: move it to step 3"}</button>
          </> : <>
            <button type="button" disabled={!ready || sending} onClick={hand} style={{ ...big, opacity: ready ? 1 : 0.4, cursor: ready ? big.cursor : "default" }}>{sending ? "Sending…" : "Done: send to Manav"}</button>
            <div style={{ fontSize: 12.5, color: C.inkMid, marginTop: 6 }}>{ready ? "He checks it and puts it back on sale." : "Finish the steps above first."}</div>
          </>}
        </div>}
      </div>}

      {check && <div style={{ borderTop: `1px solid ${C.border}` }}>
        {head(steps.length + 1, "live", "Check it, then make it live", false, places)}
        {open === "live" && <div style={{ padding: `2px 0 6px ${pad}px` }}>
          {pics == null ? <div style={{ fontSize: 12.5, color: C.inkFaint, marginBottom: 10 }}>Reading its photos from Etsy…</div>
            : pics.length > 0 && <div style={{ marginBottom: 12 }}>
              <div style={label}>On Etsy now · {pics.filter(m => !m.video).length} photo{pics.filter(m => !m.video).length === 1 ? "" : "s"}{pics.some(m => m.video) ? " + video" : ""}{plan.newPhotos ? ` · the first ${plan.newPhotos} ${plan.newPhotos === 1 ? "is" : "are"} new` : ""}</div>
              <div style={{ display: "flex", gap: 6, overflowX: "auto", paddingBottom: 4 }}>
                {pics.map((m, i) => {
                  const fresh = !m.video && pics.slice(0, i + 1).filter(x => !x.video).length <= (plan.newPhotos || 0);
                  return (
                    <a key={m.id || `v${i}`} href={m.src} target="_blank" rel="noreferrer" style={{ flex: "none", position: "relative", display: "block", width: 92, height: 92, borderRadius: 9, overflow: "hidden", border: `2px solid ${fresh || (m.video && plan.newVideo) ? C.green : C.border}`, background: C.card }}>
                      {(m.video ? m.poster : m.full || m.src) && <img src={m.video ? m.poster : m.full || m.src} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />}
                      {m.video && <span style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontSize: 26, textShadow: "0 1px 6px rgba(0,0,0,.6)" }}>▶</span>}
                      {(fresh || (m.video && plan.newVideo)) && <span style={{ position: "absolute", left: 4, top: 4, background: C.green, color: "#fff", borderRadius: 5, fontSize: 10, fontWeight: 800, padding: "1px 5px" }}>NEW</span>}
                    </a>
                  );
                })}
              </div>
            </div>}
          <LiveSheet j={j} salePct={salePct} storeFrom={storeFrom} lined={lined} startOn={chans} startQty={+plan.qty || 0} stockBy={plan.stockBy} busy={busy} opening={opening} onGo={onRenewNow} />
        </div>}
      </div>}

      <div style={{ display: "flex", gap: 16, marginTop: 10, flexWrap: "wrap" }}>
        {!check && !plan.problem && prob == null && <button type="button" onClick={() => setProb("")} style={link}>Problem? Tell Manav</button>}
        {check && back == null && <button type="button" onClick={() => setBack("")} style={link}>↩ Not right: send back to the team</button>}
        {check && <button type="button" onClick={onSkip} disabled={busy || lined} style={link}>Don't renew</button>}
        {check && <SoldButton onSold={onSold} busy={selling} disabled={busy || lined} style={link} label="Sold: show as Sold on EE" sure="Sure? Tap again to show it as Sold" doing="Marking it sold…" />}
        <button type="button" onClick={onFull} disabled={opening} style={link}>Open the full listing</button>
      </div>
      {prob != null && <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
        <input value={prob} onChange={e => setProb(e.target.value)} onKeyDown={e => { if (e.key === "Enter") sendProb(); }} autoFocus placeholder="What is the problem? Can't find it, it's chipped…"
          style={{ ...FI(), flex: 1, minWidth: 180, fontSize: 16, boxSizing: "border-box" }} />
        <button type="button" onClick={sendProb} disabled={!prob.trim()} style={{ padding: "9px 14px", borderRadius: 9, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 13, cursor: "pointer", opacity: prob.trim() ? 1 : 0.4 }}>Tell Manav</button>
        <button type="button" onClick={() => setProb(null)} style={{ padding: "9px 14px", borderRadius: 9, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 13, cursor: "pointer" }}>Cancel</button>
      </div>}
      {back != null && <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
        <input value={back} onChange={e => setBack(e.target.value)} onKeyDown={e => { if (e.key === "Enter") sendBack(); }} autoFocus placeholder="What should they fix? Photos too dark, wrong count…"
          style={{ ...FI(), flex: 1, minWidth: 180, fontSize: 16, boxSizing: "border-box" }} />
        <button type="button" onClick={sendBack} disabled={!back.trim()} style={{ padding: "9px 14px", borderRadius: 9, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 13, cursor: "pointer", opacity: back.trim() ? 1 : 0.4 }}>Send back</button>
        <button type="button" onClick={() => setBack(null)} style={{ padding: "9px 14px", borderRadius: 9, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 13, cursor: "pointer" }}>Cancel</button>
      </div>}
    </div>
  );
}

/* Has its size written down anywhere the ERP can see: the listing's own
   fields, or the title or description. (Etsy's dimension fields are checked
   when the listing itself is read.) */
const knownDims = (row, erp) => (!!erp && (["width", "height", "depth"].some(k => parseFloat(erp[k]) > 0) || /\d/.test(String(erp.size || ""))))
  || textHasDims(row.title, erp?.title, erp?.description);

/* Renewing, on one small sheet: every place the piece sells, what it costs
   there, and one button. Etsy shows its price and what a buyer pays in the
   usual sale. Any price can be typed over; a place the piece isn't on yet can
   be ticked and given a price. "List it" does all of it: the other places
   first, then the renewal. startOn: places to start ticked (Manav's choice
   when he gave it to the team). startQty: the count the team put on the card. */
function LiveSheet({ j, salePct = 25, storeFrom, lined = false, startOn = null, startQty = 0, stockBy = "", busy, opening, onGo, onCancel, onFull }) {
  const { row, erp, plan, card } = j;
  const phone = mob();
  const expired = row.state === "expired";
  const was = Math.round(+row.price || 0);
  const planPrice = plan?.verdict === "renew" && +plan.price > 0 ? Math.round(+plan.price) : 0;
  const [etsy, setEtsy] = useState(String(planPrice || was || ""));
  const stateOf = k => erp?.platforms?.[k]?.status || "";
  const liveOn = k => stateOf(k) === "active";
  /* The other Etsy shop has a line only when the piece is already live there:
     renewing keeps it on this shop, and one piece isn't put on both from here. */
  const rest = CHANNELS.filter(c => c.key !== "etsy" && (c.key !== "etsy_ee" || liveOn("etsy_ee")));
  const saved = c => c.key === "etsy_ee" ? "" : String(erp?.[c.priceField] ?? "").trim();
  const [prices, setPrices] = useState(() => Object.fromEntries(rest.map(c => [c.key, saved(c)])));
  const [add, setAdd] = useState(() => new Set((startOn || []).filter(k => k !== "etsy" && k !== "etsy_ee" && !liveOn(k))));
  const [qty, setQty] = useState(String(+startQty > 0 ? startQty : row.qty || 1));
  useEffect(() => { if (+startQty > 0) setQty(String(startQty)); }, [startQty]);
  const pcs = cardPcs(card);
  const etsyNew = !row.variations && +etsy > 0 && Math.round(+etsy) !== was ? Math.round(+etsy) : 0;
  const onSale = salePct > 0 && salePct < 100;
  const pays = v => Math.round(v * (1 - salePct / 100));
  const money = (c, v) => c.cur === "₹" ? inr(v) : `$${(+v).toLocaleString("en-US")}`;
  // A count changed here is the count everywhere: every place it is live is given the same one.
  const qtyNew = !row.variations && +qty > 0 && +qty !== +row.qty ? +qty : 0;
  // What "List it" sends to each other place: one it is going onto, one whose price changed, or all of them for a new count.
  const rows = rest.map(c => {
    const live = liveOn(c.key), on = live || add.has(c.key), val = String(prices[c.key] || "").trim();
    const changed = c.key === "etsy_ee" ? live && !!etsyNew : +val > 0 && val !== saved(c);
    const needsPrice = on && !live && c.key !== "etsy_ee" && !(+val > 0) && !(c.key === "store" && (+etsy > 0 || was > 0));
    return { c, live, on, val, changed, needsPrice, go: on && (!live || changed || !!qtyNew) && !needsPrice };
  });
  // The store with no price of its own takes one worked out from the Etsy price.
  const storeAuto = !saved(CHANNELS.find(c => c.key === "store")) && !(+prices.store > 0) ? +storeFrom?.(+etsy || was) || 0 : 0;
  const lacking = rows.filter(x => x.needsPrice);
  const others = rows.filter(x => x.go).map(x => ({ key: x.c.key, price: x.changed && x.c.key !== "etsy_ee" ? +x.val : 0 }));
  const qtyOk = row.variations || +qty > 0;
  const go = () => onGo({ price: etsyNew, qty: row.variations ? 0 : +qty, others });
  /* A price that lands far from the old one (under half, or over double) is
     usually a slipped digit, and one press would put it on sale: the button
     asks once more, naming the change. Changing a figure asks afresh. */
  const far = (from, to) => from > 0 && to > 0 && (to < from * 0.5 || to > from * 2);
  const jumps = [etsyNew && far(was, etsyNew) && `Etsy ${inr(was)} → ${inr(etsyNew)}`,
    ...rows.filter(x => x.go && x.changed && x.c.key !== "etsy_ee" && far(+saved(x.c), +x.val)).map(x => `${x.c.label} ${money(x.c, saved(x.c))} → ${money(x.c, x.val)}`)].filter(Boolean);
  const jumpKey = jumps.join(" | ");
  const [sure, setSure] = useState("");
  const armed = jumps.length > 0 && sure === jumpKey;
  const press = () => { if (jumps.length && !armed) setSure(jumpKey); else go(); };
  const does = [
    expired ? `renews on Etsy ($${RENEW_USD.toFixed(2)})` : "turns on auto-renew on Etsy",
    etsyNew && `Etsy price ${inr(was)} → ${inr(etsyNew)}`,
    qtyNew && `${qtyNew} to sell${rows.some(x => x.live) ? ", the same on every place it is live" : ""}`,
    ...rows.filter(x => x.go).map(x => `${x.live ? "updates" : "adds"} ${x.c.label}${x.changed && x.c.key !== "etsy_ee" ? ` at ${money(x.c, x.val)}` : ""}`),
  ].filter(Boolean);
  const cell = { padding: phone ? "8px 0" : "7px 0", borderTop: `1px solid ${C.border}`, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" };
  const name = { fontSize: 14, fontWeight: 800, color: C.ink, width: phone ? "auto" : 190, flex: phone ? "1 1 100%" : "none" };
  const tag = (text, color, bg) => <span style={{ fontSize: 11, fontWeight: 800, color, background: bg, borderRadius: 6, padding: "2px 7px", marginLeft: 6, whiteSpace: "nowrap" }}>{text}</span>;
  const box = (cur, value, onChange, changed, placeholder) => (
    <span style={{ display: "inline-flex", alignItems: "center", border: `1.5px solid ${changed ? C.blue : C.border}`, borderRadius: 9, background: C.surface, padding: "0 8px", flex: "none" }}>
      <span style={{ fontSize: 14, color: C.inkMid }}>{cur}</span>
      <input value={value} onChange={e => onChange(e.target.value.replace(/[^\d.]/g, ""))} inputMode="decimal" placeholder={placeholder || "price"}
        style={{ border: "none", outline: "none", background: "transparent", color: C.ink, fontSize: 16, fontWeight: 700, width: 86, padding: "7px 4px" }} />
    </span>
  );
  const note = { fontSize: 12.5, color: C.inkMid, flex: 1, minWidth: 140 };
  return (
    <div style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${C.border}`, ...(busy || lined ? { opacity: 0.6, pointerEvents: "none" } : {}) }} onClick={e => e.stopPropagation()}>
      {/* Once pressed, what was typed is what goes: the sheet holds still while it waits or runs. */}
      <div style={{ fontSize: 13, fontWeight: 800, color: C.ink, marginBottom: 6 }}>Where it sells, and at what price. Tap a price to change it.</div>
      <div style={cell}>
        <span style={name}>Etsy{tag(expired ? "expired" : "live", expired ? C.amber : C.green, expired ? C.amberBg : C.greenBg)}</span>
        {row.variations ? <span style={{ fontSize: 14, fontWeight: 700 }}>from {inr(was)}</span> : <>
          {box("₹", etsy, setEtsy, !!etsyNew)}
          {onSale && <>
            <span style={{ fontSize: 12.5, color: C.inkMid, flex: "none" }}>listed → after {salePct}% off</span>
            {box("₹", +etsy > 0 ? String(pays(+etsy)) : "", v => setEtsy(+v > 0 ? String(Math.round(+v / (1 - salePct / 100))) : ""), !!etsyNew, "buyer pays")}
          </>}
        </>}
        <span style={note}>
          {row.variations ? "It has options, each with its own price: change those in the full listing."
            : etsyNew ? `was ${inr(was)}${onSale ? ` → ${inr(pays(was))}` : ""}` : onSale ? "what the buyer pays" : ""}
        </span>
      </div>
      {rows.map(x => {
        const c = x.c, st = stateOf(c.key);
        return (
          <div key={c.key} style={cell}>
            <span style={name}>
              {!x.live && <input type="checkbox" checked={add.has(c.key)} onChange={() => setAdd(s => { const n = new Set(s); if (n.has(c.key)) n.delete(c.key); else n.add(c.key); return n; })} style={{ marginRight: 7, width: 16, height: 16, verticalAlign: "-3px" }} />}
              {c.label}{x.live ? tag("live", C.green, C.greenBg) : st && st !== "deleted" ? tag(STATE_WORD[st] || st, C.inkMid, C.card) : null}
            </span>
            {c.key === "etsy_ee" ? <span style={{ fontSize: 13, color: C.inkMid, flex: "none" }}>same price as Etsy</span>
              : box(c.cur, prices[c.key], v => { setPrices(p => ({ ...p, [c.key]: v })); if (!x.live && +v > 0) setAdd(s => new Set(s).add(c.key)); }, x.changed, c.key === "store" && !saved(c) ? (storeAuto ? String(storeAuto) : "from Etsy") : "price")}
            <span style={{ ...note, color: x.needsPrice ? C.amber : C.inkMid }}>
              {x.needsPrice ? "Type its price to add it here." : x.live ? (x.changed ? `was ${saved(c) ? money(c, saved(c)) : "not set"}` : c.key === "store" && storeAuto ? "worked out from the Etsy price" : "")
                : x.on ? (c.key === "store" && storeAuto ? `Goes up at $${storeAuto}, worked out from the Etsy price.` : "Goes up when you list.") : "Not listed here. Tick it to add."}
            </span>
          </div>
        );
      })}
      {!row.variations && <div style={cell}>
        <span style={name}>How many to sell</span>
        <input value={qty} onChange={e => setQty(e.target.value.replace(/\D/g, ""))} inputMode="numeric" style={{ ...FI(), width: 76, fontSize: 16, textAlign: "center", boxSizing: "border-box", flex: "none" }} />
        <span style={note}>Etsy has {row.qty}{+startQty > 0 ? ` · ${byName(stockBy)} put ${startQty} on the stock card` : pcs > 0 ? ` · stock card has ${pcs}` : ""}
          {pcs > 0 && pcs !== +qty && <button type="button" onClick={() => setQty(String(pcs))} style={{ marginLeft: 8, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, borderRadius: 8, padding: "4px 9px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>Use {pcs}</button>}</span>
      </div>}
      {jumps.length > 0 && <div style={{ marginTop: 10, background: C.amberBg, color: C.amber, borderRadius: 9, padding: "8px 12px", fontSize: 13, fontWeight: 700, lineHeight: 1.45 }}>
        ⚠ Big price change: {jumps.join(", ")}. {armed ? "Press the button again if that is right." : "Is that right? The button asks once more."}</div>}
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginTop: 12 }}>
        <button type="button" disabled={busy || lined || opening || !qtyOk || lacking.length > 0} onClick={press}
          style={{ padding: "12px 26px", borderRadius: 10, border: "none", background: armed ? C.amber : C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 15, cursor: busy || lined ? "wait" : "pointer", opacity: !qtyOk || lacking.length ? 0.4 : 1, width: phone ? "100%" : "auto" }}>
          {busy ? "Listing…" : lined ? "Waiting its turn…" : opening ? "Opening…" : armed ? "Yes, that's right" : expired ? "List it" : "Keep it up"}</button>
        {onCancel && <button type="button" onClick={onCancel} disabled={busy || lined} style={{ padding: "11px 16px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 13, cursor: "pointer", width: phone ? "100%" : "auto" }}>Cancel</button>}
        <span style={{ fontSize: 12.5, color: C.inkMid, flex: 1, minWidth: 180, lineHeight: 1.45 }}>{does.join(" · ").replace(/^./, m => m.toUpperCase())}.</span>
        {onFull && <button type="button" onClick={onFull} style={{ border: "none", background: "none", padding: 0, color: C.inkMid, fontSize: 12, cursor: "pointer", textDecoration: "underline" }}>Open the full listing</button>}
      </div>
    </div>
  );
}

/* One listing for Manav to decide on: what it is, the suggestion and why, and
   three ways out: renew it as it is (one click), give it to the team with
   what to fix first, or don't renew. The numbers behind the suggestion are a
   tap away, not on the row. */
function DecideRow({ j, nowMs, fee, usdRate, briefs, simReady, busy, lined, opening, selling, salePct, storeFrom, onRenewNow, onSend, onSkip, onSold, onFull, loadPhotos }) {
  const { row, card, erp, v, why, hard } = j;
  const phone = mob();
  const tone = TONE[v] || TONE[""];
  const expired = row.state === "expired";
  const no = !!hard || v === "skip";   // the suggestion is not to renew
  const [panel, setPanel] = useState("");   // "" | "live" | "send" | "numbers"
  const touched = useRef(false);
  const [saving, setSaving] = useState(false);
  // What is missing starts ticked: no stock card, no size written anywhere.
  const [d, setD] = useState(() => ({ link: !card, dims: !knownDims(row, erp), photos: false, video: false, reprice: false, price: "", note: "", channels: ["etsy"] }));
  // Every other place the ERP has it: live, a draft, sold.
  const elsewhere = wherePlaces(row, erp).filter(x => x.key !== "etsy");
  const set = patch => { touched.current = true; setD(x => ({ ...x, ...patch })); };
  // Etsy has its dimensions though the ERP doesn't: nothing to add.
  useEffect(() => {
    if (panel !== "send") return;
    let live = true;
    loadPhotos?.(row).then(list => { if (live && list?.dims && !touched.current) setD(x => ({ ...x, dims: false })); }).catch(() => {});
    return () => { live = false; };
  }, [panel]); // eslint-disable-line react-hooks/exhaustive-deps
  // Something for the team to do, or only something for Manav's own last step.
  const forTeam = d.link || d.dims || d.photos || d.video || !!d.note.trim();
  const nothing = !forTeam && !d.reprice && d.channels.join() === "etsy";
  const priceMissing = d.reprice && !(+d.price > 0);
  const send = async () => {
    if (saving || priceMissing || nothing) return;
    setSaving(true);
    try { await onSend({ verdict: "renew", link: d.link, dims: d.dims, reshoot: d.photos || d.video, shootPhoto: d.photos, shootVideo: d.video, reprice: d.reprice, price: d.reprice ? d.price : "", note: d.note, channels: d.channels }); }
    catch { setSaving(false); }   // sent: the row leaves the list; not sent: the toast says why
  };
  const btn = primary => ({ padding: phone ? "11px 10px" : "9px 14px", borderRadius: 9, fontWeight: 800, fontSize: 13, whiteSpace: "nowrap", flex: phone ? 1 : "none", cursor: busy || opening ? "wait" : "pointer",
    border: primary ? "1px solid transparent" : `1px solid ${C.border}`, background: primary ? C.ink : C.surface, color: primary ? "#FAF0DC" : C.ink });
  const tick = (key, label) => (
    <button key={key} type="button" onClick={() => set({ [key]: !d[key] })}
      style={{ padding: "9px 13px", borderRadius: 10, fontSize: 13.5, fontWeight: 700, cursor: "pointer", border: `1.5px solid ${d[key] ? C.blue : C.border}`, background: d[key] ? C.blueBg : C.surface, color: C.ink }}>
      {d[key] ? "☑" : "☐"} {label}</button>
  );
  return (
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderLeft: `4px solid ${tone.fg}`, borderRadius: 12, padding: phone ? 12 : "12px 16px" }}>
      <div style={{ display: "flex", gap: 12, alignItems: phone ? "stretch" : "center", flexDirection: phone ? "column" : "row" }}>
        <div style={{ display: "flex", gap: 12, flex: 1, minWidth: 0 }}>
          <a href={row.url} target="_blank" rel="noreferrer" style={{ flex: "none" }}>
            {row.img ? <img src={row.img} alt="" style={{ width: 64, height: 64, borderRadius: 9, objectFit: "cover", background: C.card, display: "block" }} />
              : <div style={{ width: 64, height: 64, borderRadius: 9, background: C.card }} />}
          </a>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 11, fontWeight: 800, letterSpacing: ".04em", color: tone.fg, background: tone.bg, borderRadius: 6, padding: "2px 8px", flex: "none" }}>{tone.label}</span>
              <span style={{ fontSize: 12, color: v ? C.ink : C.inkFaint, ...(phone ? { lineHeight: 1.3 } : { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }) }}>{why}</span>
            </div>
            <a href={row.url} target="_blank" rel="noreferrer" style={{ fontSize: 14, fontWeight: 700, color: C.ink, textDecoration: "none", marginTop: 4, overflow: "hidden",
              ...(phone ? { display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", lineHeight: 1.3 } : { display: "block", whiteSpace: "nowrap", textOverflow: "ellipsis" }) }}>{unescape(row.title)}</a>
            <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 3, ...(phone ? { lineHeight: 1.5 } : { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }) }}>
              {inr(row.price)}{row.variations ? " and up" : ""} · {row.qty} left · ♥ {row.favs} · {expired ? `ended ${ago(nowMs - row.ends * 1000)}` : row.ends * 1000 - nowMs < DAY ? "ends today" : `ends in ${span(row.ends * 1000 - nowMs)}`}
              {" · "}<span style={{ color: card ? C.inkMid : C.amber }}>{card ? `📦 ${card.sku || card.material || "stock card"}${card.location ? ` · 📍 ${card.location}` : ""}` : "no stock card"}</span>
              {" · "}<span style={{ color: elsewhere.some(x => x.live) ? C.green : C.inkFaint }}>{elsewhere.length
                ? `also on ${elsewhere.map(x => `${x.label} (${x.state})`).join(", ")}` : erp ? "only on Etsy" : "only on Etsy, not in the ERP"}</span>
              {" · "}<button type="button" onClick={() => setPanel(p => p === "numbers" ? "" : "numbers")} style={{ border: "none", background: "none", padding: 0, color: C.blue, fontSize: 11.5, cursor: "pointer" }}>{panel === "numbers" ? "hide numbers" : "numbers"}</button>
            </div>
          </div>
        </div>
        <div style={phone ? { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 } : { display: "flex", gap: 8, flex: "none" }}>
          <button type="button" onClick={() => setPanel(p => p === "live" ? "" : "live")} disabled={busy || opening} title="Shows where it sells and at what price, with one button to list it"
            style={{ ...btn(!no), ...(panel === "live" ? { background: C.blueBg, color: C.ink, borderColor: C.blue } : {}) }}>
            {busy ? "Listing…" : lined ? "Waiting…" : opening ? "Opening…" : expired ? "Renew now" : "Keep it up"}</button>
          <button type="button" onClick={() => setPanel(p => p === "send" ? "" : "send")} disabled={busy || lined} title="Choose what the team fixes first, and leave them a comment"
            style={{ ...btn(false), ...(panel === "send" ? { borderColor: C.blue, background: C.blueBg } : {}) }}>Give to team</button>
          <button type="button" onClick={onSkip} disabled={busy || lined} title="Leaves the queue. It can be brought back from Done." style={{ ...btn(no), ...(no ? {} : { color: C.inkMid, fontWeight: 700 }) }}>Don't renew</button>
          <SoldButton onSold={onSold} busy={selling} disabled={busy || lined || opening} title="It sold: doesn't renew it, and shows it as Sold on eartheditions.co. Two taps."
            style={{ ...btn(false), color: C.inkMid, fontWeight: 700, cursor: selling ? "wait" : "pointer" }} />
        </div>
      </div>
      {panel === "live" && <LiveSheet j={j} salePct={salePct} storeFrom={storeFrom} lined={lined} busy={busy} opening={opening} onGo={onRenewNow} onCancel={() => setPanel("")} onFull={onFull} />}
      {panel === "send" && <div style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${C.border}` }}>
        <div style={{ fontSize: 13, fontWeight: 800, color: C.ink, marginBottom: 8 }}>What should the team do first? It comes back to you to make live.</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {tick("link", "📦 Link its stock card")}
          {tick("dims", "📐 Add dimensions")}
          {tick("photos", "📷 New photos")}
          {tick("video", "🎬 New video")}
          {tick("reprice", "💰 New price")}
          {d.reprice && <input value={d.price} onChange={e => set({ price: e.target.value.replace(/[^\d.]/g, "") })} inputMode="decimal" placeholder={`now ${inr(row.price)}`} autoFocus
            style={{ ...FI(), width: 130, fontSize: 14, borderColor: priceMissing ? C.amber : undefined }} />}
        </div>
        <textarea value={d.note} onChange={e => set({ note: e.target.value })} placeholder="A comment for the team (optional)" rows={2}
          style={{ ...FI(), width: "100%", marginTop: 10, fontSize: 14, resize: "vertical", boxSizing: "border-box", fontFamily: "inherit" }} />
        <div style={{ fontSize: 13, fontWeight: 800, color: C.ink, margin: "12px 0 8px" }}>Where should it go live?</div>
        <ChannelChips value={d.channels} onChange={c => set({ channels: c })} erp={erp} />
        <div style={{ display: "flex", gap: 8, marginTop: 10, alignItems: "center", flexWrap: "wrap" }}>
          <button type="button" onClick={send} disabled={saving || priceMissing || nothing} style={{ ...btn(true), flex: "none", opacity: priceMissing || nothing ? 0.4 : 1 }}>{saving ? "Sending…" : forTeam || nothing ? "Send to team" : "Skip the team: to step 3"}</button>
          <button type="button" onClick={() => setPanel("")} style={{ ...btn(false), flex: "none" }}>Cancel</button>
          <span style={{ fontSize: 12, color: C.inkFaint }}>{priceMissing ? "Type the new price." : nothing ? "Tick what they should do, or write them a comment."
            : forTeam ? "They do these in order and send it back. You check it and make it live." : "Nothing here for the team, so it waits in step 3 for you."}</span>
          <div style={{ flex: 1 }} />
          <button type="button" onClick={onFull} style={{ border: "none", background: "none", padding: 0, color: C.inkMid, fontSize: 12, cursor: "pointer", textDecoration: "underline" }}>Open the full listing</button>
        </div>
      </div>}
      {panel === "numbers" && <>
        <div style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${C.border}` }}><WhereListed row={row} erp={erp} /></div>
        <RowNumbers j={j} nowMs={nowMs} fee={fee} usdRate={usdRate} briefs={briefs} simReady={simReady} />
      </>}
    </div>
  );
}

/* Manav's review, one piece at a time in the list's order. On a phone it fills
   the screen like reels: swipe up when done (it saves) for the next piece,
   down to go back, tap the right or left of the photo for its other photos.
   Four marks — stock card, reshoot, reprice, skip — and a comment, which
   Madiha works from. Swiping past a piece with nothing marked saves it as
   "renew as it is", so every piece looked at counts as reviewed. */
function Review({ list, i, planById, usdRate, nowMs, onSave, onRenewNow, onMove, onClose, loadPhotos, deletePhoto, showToast }) {
  const done = list.filter(j => reviewed(planById.get(j.row.id))).length;
  const phone = mob();
  const top = useRef(null);
  useEffect(() => { if (!phone) top.current?.scrollIntoView({ block: "start" }); }, [i]); // eslint-disable-line react-hooks/exhaustive-deps
  // A phone review covers the page, so the page behind it mustn't scroll.
  useEffect(() => {
    if (!phone) return;
    const was = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = was; };
  }, [phone]);
  const counter = `${Math.min(i + 1, list.length)} of ${list.length} · ${done} reviewed`;
  if (i >= list.length) {
    const end = (
      <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: 30, textAlign: "center", margin: phone ? "auto 16px" : 0 }}>
        <div style={{ fontFamily: serif, fontSize: 24, color: C.ink }}>That's all {list.length}</div>
        <div style={{ fontSize: 13, color: C.inkMid, margin: "6px 0 16px" }}>{done} reviewed. What you gave to the team is on their list, with your comments.</div>
        <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
          {list.length > 0 && <button type="button" onClick={() => onMove(list.length - 1)} style={{ padding: "10px 16px", borderRadius: 9, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 13, cursor: "pointer" }}>‹ Last one</button>}
          <button type="button" onClick={onClose} style={{ padding: "10px 18px", borderRadius: 9, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 13, cursor: "pointer" }}>Back to the list</button>
        </div>
      </div>
    );
    return phone
      ? <div style={{ position: "fixed", inset: 0, zIndex: 3000, background: "#111", display: "flex", flexDirection: "column", justifyContent: "center" }}>{end}</div>
      : <div ref={top}>{end}</div>;
  }
  const j = list[i], nextJ = list[i + 1];
  const card = <ReviewCard key={j.row.id} j={j} plan={planById.get(j.row.id)} usdRate={usdRate} nowMs={nowMs} phone={phone} counter={counter}
    loadPhotos={loadPhotos} deletePhoto={deletePhoto} showToast={showToast} onClose={onClose} onSave={p => onSave(j.row, p)} onRenewNow={onRenewNow ? () => onRenewNow(j) : null} onPrev={i > 0 ? () => onMove(i - 1) : null} onNext={() => onMove(i + 1)} />;
  // The next piece's photo, fetched ahead so a swipe doesn't wait on it.
  const ahead = nextJ?.row.img ? <img src={bigImg(nextJ.row.img)} alt="" style={{ display: "none" }} /> : null;
  if (phone) return <div style={{ position: "fixed", inset: 0, zIndex: 3000, background: "#111" }}>{card}{ahead}</div>;
  return (
    <div>
      <div ref={top} style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12, flexWrap: "wrap", scrollMarginTop: 120 }}>
        <button type="button" onClick={onClose} style={{ border: `1px solid ${C.border}`, background: C.surface, color: C.ink, borderRadius: 8, padding: "7px 12px", fontSize: 12.5, fontWeight: 700, cursor: "pointer" }}>← Back to the list</button>
        <div style={{ flex: 1 }} />
        <span style={{ fontSize: 12.5, color: C.inkMid }}>{counter} · ← → photos · Enter for next</span>
      </div>
      {card}{ahead}
    </div>
  );
}

/* Where else the piece is on sale, and at what, from the ERP's own record (the
   same platforms and price fields as Listing Manager's PLATFORMS). This Etsy
   listing is the row itself, so its state comes from Etsy, not the ERP copy. */
const PLACES = [
  { key: "etsy",          label: "Etsy · Atyahara", field: "price_etsy",          cur: "INR" },
  { key: "etsy_ee",       label: "Etsy · EE",       field: "price_etsy",          cur: "INR" },
  { key: "shopify_aty",   label: "atyahara.com",    field: "price_shopify_aty",   cur: "INR" },
  { key: "store",         label: "EE store",        field: "price_store",         cur: "USD", alt: "price_store_inr" },
  { key: "trade",         label: "Trade site",      field: "price_trade",         cur: "USD" },
  { key: "ebay",          label: "eBay",            field: "price_ebay",          cur: "USD" },
  { key: "shopify_earth", label: "Old Shopify",     field: "price_shopify_earth", cur: "USD" },
];
const STATE_WORD = { active: "live", draft: "draft", queued: "queued", sold: "sold", expired: "expired", inactive: "inactive" };
function wherePlaces(row, erp) {
  const out = [];
  for (const p of PLACES) {
    const v = p.key === "etsy" ? { status: row.state === "expired" ? "expired" : "active", url: row.url } : erp?.platforms?.[p.key];
    if (!v || !Object.keys(v).length || v.status === "deleted") continue;
    if (p.key !== "etsy" && !v.status && !v.listing_id && !v.product_id && !v.item_id && !v.url) continue;
    const own = p.key === "etsy" ? +row.price || 0 : +erp?.[p.field] || 0;   // in the platform's currency
    const alt = p.alt ? +erp?.[p.alt] || 0 : 0;                             // the store's rupee price, when it has no dollar one
    const price = own ? (p.cur === "INR" ? inr(own) : `$${Math.round(own).toLocaleString("en-US")}`) : alt ? inr(alt) : "";
    out.push({ key: p.key, label: p.label, state: STATE_WORD[v.status] || v.status || "listed", live: v.status === "active", price, url: v.url || "" });
  }
  return out;
}
function WhereListed({ row, erp, phone }) {
  const places = wherePlaces(row, erp);
  const faint = phone ? "rgba(255,255,255,.6)" : C.inkFaint;
  if (!erp) return <div style={{ fontSize: 12, color: faint }}>Listed on: Atyahara Etsy only (not in the ERP)</div>;
  return (
    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
      <span style={{ fontSize: 11.5, color: faint }}>Listed on</span>
      {places.map(p => {
        const style = { fontSize: 12, padding: "4px 8px", borderRadius: 7, textDecoration: "none", whiteSpace: "nowrap",
          border: `1px solid ${p.live ? (phone ? "rgba(98,201,128,.6)" : C.green) : phone ? "rgba(255,255,255,.2)" : C.border}`,
          color: phone ? "#fff" : C.ink, background: p.live ? (phone ? "rgba(98,201,128,.14)" : C.greenBg) : "transparent" };
        const body = <><b>{p.label}</b> · {p.state}{p.price ? ` · ${p.price}` : " · no price set"}</>;
        return p.url ? <a key={p.label} href={p.url} target="_blank" rel="noreferrer" style={style}>{body}</a> : <span key={p.label} style={style}>{body}</span>;
      })}
      {erp.qty != null && <span style={{ fontSize: 11.5, color: faint }}>· {erp.type === "repeatable" ? "repeatable" : "one-off"}, {erp.qty} in stock</span>}
    </div>
  );
}

/* What the piece has done on Etsy: sales, reviews, what it has cost in fees
   and what's left, at a glance on the review card. Ad spend isn't per
   listing in Etsy's ledger (the ads are bought for the shop), so it isn't here. */
function Numbers({ row, st, e, reviews, nowMs, phone }) {
  const sold = st && !st.error;
  const cell = (big, label, color) => (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: 15, fontWeight: 800, color: color || (phone ? "#fff" : C.ink), whiteSpace: "nowrap" }}>{big}</div>
      <div style={{ fontSize: 10.5, color: phone ? "rgba(255,255,255,.6)" : C.inkFaint, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{label}</div>
    </div>
  );
  const dots = "…";
  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px 10px", marginTop: 10, padding: "8px 10px", borderRadius: 10,
      background: phone ? "rgba(255,255,255,.06)" : C.surfaceAlt || "rgba(0,0,0,.03)" }}>
      {cell(sold ? st.units : dots, sold && st.units ? `sold · last ${when(st.last)}` : "sold")}
      {cell(e ? inr(e.revenue) : dots, "sold for")}
      {cell(reviews ? (reviews.count ? `${reviews.count} · ${reviews.avg.toFixed(1)}★` : "0") : dots, "reviews")}
      {cell(`♥ ${row.favs || 0}`, "favourites")}
      {cell(e ? `${e.renewals}×` : dots, "renewed")}
      {cell(e ? inr(e.listing) : dots, "listing + renewal fees")}
      {cell(e ? inr(e.spent) : dots, "all Etsy fees")}
      {cell(e ? inr(e.net) : dots, "net after fees", e ? (e.net > 0 ? C.green : e.net < 0 ? C.red : undefined) : undefined)}
    </div>
  );
}

const MARKS = [
  { key: "link", label: "📦 Stock card", sub: "link or make" },
  { key: "reshoot", label: "☀️ Reshoot", sub: "in sunlight" },
  { key: "dims", label: "📐 Dimensions", sub: "add them" },
  { key: "reprice", label: "💰 Reprice", sub: "" },
  { key: "skip", label: "✕ Skip", sub: "don't renew" },
];

function ReviewCard({ j, plan, usdRate, nowMs, phone, counter, loadPhotos, deletePhoto, showToast, onSave, onRenewNow, onPrev, onNext, onClose }) {
  const { row, st, card, erp, e } = j;
  // A new piece starts with what's missing ticked: no stock card, no dimensions.
  const erpDims = (!!erp && (["width", "height", "depth"].some(k => parseFloat(erp[k]) > 0) || /\d/.test(String(erp.size || ""))))
    || textHasDims(row.title, erp?.title, erp?.description);
  const touched = useRef(false);
  const [reviews, setReviews] = useState(null);
  const [d, setD] = useState({
    skip: plan?.verdict === "skip", link: plan ? !!plan.link : !card, dims: plan ? !!plan.dims : !erpDims, reshoot: !!plan?.reshoot,
    shootPhoto: plan?.reshoot ? plan.shootPhoto !== false : true, shootVideo: plan?.reshoot ? plan.shootVideo !== false : true,
    reprice: !!(plan?.reprice || plan?.price), price: plan?.price || "", note: plan?.note || "",
  });
  const [photos, setPhotos] = useState(row.img ? [{ src: bigImg(row.img) }] : []);
  const [deleting, setDeleting] = useState(false);
  const [pic, setPic] = useState(0);
  const [saving, setSaving] = useState(false);
  const set = patch => setD(x => ({ ...x, ...patch }));
  useEffect(() => {
    let live = true;
    loadPhotos?.(row).then(list => { if (!live) return; if (list?.length) { setPhotos(list); setPic(0); } setReviews(list?.reviews || null);
      // Etsy has its dimensions though the ERP doesn't: nothing to add.
      if (!plan && list?.dims && !touched.current) setD(x => ({ ...x, dims: false })); }).catch(() => {});
    return () => { live = false; };
  }, [row.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const item = () => ({ verdict: d.skip ? "skip" : "renew", link: d.link, dims: d.dims, reshoot: d.reshoot, shootPhoto: d.shootPhoto, shootVideo: d.shootVideo, reprice: d.reprice, price: d.reprice ? d.price : "", note: d.note });
  const same = plan && (plan.verdict === (d.skip ? "skip" : "renew")) && !!plan.link === d.link && !!plan.dims === d.dims && !!plan.reshoot === d.reshoot && (!d.reshoot || ((plan.shootPhoto !== false) === d.shootPhoto && (plan.shootVideo !== false) === d.shootVideo))
    && !!(plan.reprice || plan.price) === d.reprice && Math.round(+(d.reprice ? d.price : 0) || 0) === (plan.price || 0) && d.note.trim() === (plan.note || "");
  // Done: saved (unless it's already saved just so), then the next piece.
  const done = async () => {
    if (saving) return;
    if (same) return onNext();
    setSaving(true);
    try { await onSave(item()); onNext(); } catch { /* the toast says why */ }
    setSaving(false);
  };
  /* Good as it is: back on Etsy now, in one press, with nothing for the team
     to do. The other button sends it to them with what is ticked. */
  const canRenew = !!onRenewNow && !d.skip;
  const [renewing, setRenewing] = useState(false);
  const renewIt = async () => {
    if (renewing || saving || !onRenewNow) return;
    setRenewing(true);
    const ok = await onRenewNow();
    setRenewing(false);
    if (ok) onNext();
  };
  // Later: out of the review for ten days, then back in it.
  const later = async () => {
    if (saving) return;
    setSaving(true);
    try { await onSave({ verdict: "later", note: d.note }); onNext(); } catch { /* the toast says why */ }
    setSaving(false);
  };
  const step = n => setPic(p => photos.length ? (p + n + photos.length) % photos.length : 0);
  const cur = photos[pic];
  const imgCount = photos.filter(m => m.id).length;
  // Off the Etsy listing for good; Etsy needs at least one photo left.
  const dropPhoto = async e => {
    e.stopPropagation();
    if (!cur?.id || deleting || imgCount < 2) return;
    const n = photos.filter(m => m.id).indexOf(cur) + 1;
    if (!window.confirm(`Delete photo ${n} of ${imgCount} from this Etsy listing? It can't be undone.`)) return;
    setDeleting(true);
    try { const left = await deletePhoto(row, cur.id); setPhotos(left); setPic(p => Math.min(p, Math.max(left.length - 1, 0))); showToast?.("🗑 Photo deleted on Etsy"); }
    catch (err) { showToast?.(`⚠ Couldn't delete the photo: ${err.message}`); }
    setDeleting(false);
  };

  // Desktop keys: ← → for photos, Enter for done (not while typing).
  useEffect(() => {
    if (phone) return;
    const onKey = e => {
      if (/INPUT|TEXTAREA/.test(e.target?.tagName || "")) return;
      if (e.key === "ArrowRight") step(1);
      else if (e.key === "ArrowLeft") step(-1);
      else if (e.key === "Enter") done();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Phone gestures: swipe up = done and next, swipe down = back, a tap on the photo's right or left = its next or last photo.
  const touch = useRef(null);
  const onTouchStart = e => {
    if (/INPUT|TEXTAREA/.test(e.target?.tagName || "")) { touch.current = null; return; }
    const t = e.touches[0];
    touch.current = { x: t.clientX, y: t.clientY, at: Date.now() };
  };
  const onTouchEnd = e => {
    const s = touch.current;
    touch.current = null;
    if (!s) return;
    const t = e.changedTouches[0], dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (Math.abs(dy) > 60 && Math.abs(dy) > Math.abs(dx) * 1.2) { dy < 0 ? done() : onPrev?.(); return; }
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) { step(dx < 0 ? 1 : -1); return; }
  };
  const onPhotoTap = e => {
    const r = e.currentTarget.getBoundingClientRect();
    step(e.clientX - r.left > r.width / 2 ? 1 : -1);
  };

  const sold = st && !st.error;
  const facts = [
    `${inr(row.price)}${usdRate ? ` · ${usd(row.price, usdRate)}` : ""}`,
    row.state === "expired" ? `ended ${ago(nowMs - row.ends * 1000)}` : `ends in ${span(row.ends * 1000 - nowMs)}`,
    `listed ${when(row.first)}`,
    `♥ ${row.favs}`,
    sold ? (st.units ? `sold ${st.units}, last ${when(st.last)}` : "never sold") : "",
  ].filter(Boolean).join(" · ");
  const stockLine = card ? `📦 ${card.sku || card.material || "Stock card"} · ${card.qty || 0} ${card.unit || ""}${card.location ? ` · 📍 ${card.location}` : ""}`
    : erp ? "📦 Not linked to a stock card" : "📦 No stock card yet";

  const dots = photos.length > 1 && (
    <div style={{ position: "absolute", top: 10, left: 0, right: 0, display: "flex", gap: 4, justifyContent: "center", pointerEvents: "none" }}>
      {photos.map((m, k) => m.video
        ? <span key={k} style={{ fontSize: 9, lineHeight: "6px", color: k === pic ? "#fff" : "rgba(255,255,255,.6)" }}>▶</span>
        : <span key={k} style={{ width: k === pic ? 18 : 6, height: 6, borderRadius: 3, background: k === pic ? "#fff" : "rgba(255,255,255,.45)", transition: "width .15s" }} />)}
    </div>
  );
  const photo = (
    <div onClick={onPhotoTap} style={{ position: "relative", width: "100%", height: "100%", cursor: photos.length > 1 ? "pointer" : "default", userSelect: "none" }}>
      {cur?.video ? <video key={cur.src} src={cur.src} poster={cur.poster} controls playsInline autoPlay muted loop onClick={e => e.stopPropagation()}
          style={{ width: "100%", height: "100%", objectFit: "contain", display: "block", background: "#000" }} />
        : cur ? <img key={cur.src} src={cur.src} alt="" draggable={false} style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }}
          onError={e => { if (cur.full && e.currentTarget.src !== cur.full) e.currentTarget.src = cur.full; }} />
        : <div style={{ width: "100%", height: "100%", background: "#222" }} />}
      {cur?.id && imgCount > 1 && deletePhoto && <button type="button" onClick={dropPhoto} disabled={deleting} title="Delete this photo from the Etsy listing"
        style={{ position: "absolute", top: phone ? 22 : 10, right: 10, border: "none", borderRadius: 16, padding: "6px 10px", fontSize: 12, fontWeight: 700,
          background: "rgba(0,0,0,.55)", color: "#fff", cursor: deleting ? "wait" : "pointer" }}>{deleting ? "Deleting…" : "🗑 Delete photo"}</button>}
      {dots}
      {photos.length > 1 && !phone && <>
        <span style={{ position: "absolute", left: 8, top: "50%", transform: "translateY(-50%)", color: "#fff", fontSize: 30, textShadow: "0 1px 4px #000", pointerEvents: "none" }}>‹</span>
        <span style={{ position: "absolute", right: 8, top: "50%", transform: "translateY(-50%)", color: "#fff", fontSize: 30, textShadow: "0 1px 4px #000", pointerEvents: "none" }}>›</span>
      </>}
    </div>
  );
  const mark = m => {
    const on = !!d[m.key], warn = m.key === "skip";
    return (
      <button key={m.key} type="button" onClick={() => {
          if (m.key === "dims") touched.current = true;
          // Skip stands alone: it clears the rest, and picking anything else takes Skip off.
          if (m.key === "skip") set(on ? { skip: false } : { skip: true, link: false, reshoot: false, dims: false, reprice: false });
          else set({ [m.key]: !on, ...(!on ? { skip: false } : {}) });
        }}
        style={{ padding: phone ? "10px 6px" : "11px 8px", borderRadius: 10, cursor: "pointer", textAlign: "center", lineHeight: 1.2,
          border: `1.5px solid ${on ? (warn ? "#E5484D" : "#4C8DF6") : phone ? "rgba(255,255,255,.25)" : C.border}`,
          background: on ? (warn ? "rgba(229,72,77,.22)" : "rgba(76,141,246,.22)") : phone ? "rgba(255,255,255,.06)" : C.surface,
          color: phone ? "#fff" : C.ink }}>
        <div style={{ fontSize: 14, fontWeight: 800 }}>{on ? "✓ " : ""}{m.label}</div>
        {m.sub && <div style={{ fontSize: 10.5, opacity: .7, marginTop: 2 }}>{m.sub}</div>}
      </button>
    );
  };
  const field = { width: "100%", fontSize: 15, padding: "10px 12px", borderRadius: 10, fontFamily: "inherit",
    ...(phone ? { background: "rgba(255,255,255,.08)", color: "#fff", border: "1px solid rgba(255,255,255,.25)", outline: "none" } : FI()) };
  const panel = (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div>
        <a href={row.url} target="_blank" rel="noreferrer" style={{ fontSize: phone ? 15 : 16, fontWeight: 800, color: phone ? "#fff" : C.ink, lineHeight: 1.3, textDecoration: "none",
          display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{unescape(row.title)}</a>
        <div style={{ fontSize: 12.5, color: phone ? "rgba(255,255,255,.75)" : C.inkMid, marginTop: 4, lineHeight: 1.45 }}>{facts}</div>
        <div style={{ fontSize: 12.5, marginTop: 2, color: card ? (phone ? "rgba(255,255,255,.75)" : C.inkMid) : (phone ? "#F5B94A" : C.amber) }}>{stockLine}</div>
        <div style={{ marginTop: 6 }}><WhereListed row={row} erp={erp} phone={phone} /></div>
        <Numbers row={row} st={st} e={e} reviews={reviews} nowMs={nowMs} phone={phone} />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: `repeat(${phone ? 3 : 5}, minmax(0, 1fr))`, gap: 6 }}>{MARKS.map(mark)}</div>
      {d.reshoot && (
        <div style={{ display: "flex", alignItems: "center", gap: 16, fontSize: 14, color: phone ? "#fff" : C.ink }}>
          <span style={{ fontSize: 12.5, color: phone ? "rgba(255,255,255,.7)" : C.inkMid }}>☀️ Reshoot</span>
          {[["shootPhoto", "Photo"], ["shootVideo", "Video"]].map(([k, label]) => (
            <label key={k} style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", fontWeight: 700 }}>
              <input type="checkbox" checked={!!d[k]} onChange={ev => set({ [k]: ev.target.checked })} style={{ width: 18, height: 18 }} />{label}
            </label>
          ))}
        </div>
      )}
      {d.reprice && <input type="number" inputMode="numeric" min="0" step="100" value={d.price} onChange={e => set({ price: e.target.value })}
        placeholder={`New price ₹ (now ${Math.round(+row.price || 0).toLocaleString("en-IN")}) — or leave it to the team`} style={field} />}
      <textarea value={d.note} onChange={e => set({ note: e.target.value })} rows={phone ? 1 : 2} placeholder="Comment for the team" style={{ ...field, resize: "none" }} />
      {phone ? (
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {canRenew ? <button type="button" onClick={renewIt} disabled={renewing || saving} style={{ padding: "10px 14px", borderRadius: 20, border: "none", background: "#fff", color: "#111", fontWeight: 800, fontSize: 13.5 }}>{renewing ? "Renewing…" : row.state === "expired" ? "Renew now" : "Keep it up"}</button>
            : <span style={{ flex: 1, fontSize: 11.5, color: "rgba(255,255,255,.55)" }}>Swipe up for next · down to go back</span>}
          {canRenew && <span style={{ flex: 1 }} />}
          <button type="button" onClick={later} disabled={saving} style={{ padding: "10px 12px", borderRadius: 20, border: "1px solid rgba(255,255,255,.3)", background: "transparent", color: "#fff", fontWeight: 700, fontSize: 13 }}>⏰ Later</button>
          <button type="button" onClick={done} disabled={saving} style={{ padding: "10px 16px", borderRadius: 20, border: canRenew ? "1px solid rgba(255,255,255,.3)" : "none", background: canRenew ? "transparent" : "#fff", color: canRenew ? "#fff" : "#111", fontWeight: 800, fontSize: 13.5 }}>{saving ? "Saving…" : d.skip ? "Done ↑" : "To team ↑"}</button>
        </div>
      ) : (
        <div style={{ display: "flex", gap: 10 }}>
          <button type="button" onClick={onPrev || undefined} disabled={!onPrev}
            style={{ padding: "12px 16px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: onPrev ? C.ink : C.inkFaint, fontWeight: 700, fontSize: 14, cursor: onPrev ? "pointer" : "default" }}>‹ Back</button>
          <button type="button" onClick={later} disabled={saving} title={`Out of your review for ${LATER_DAYS} days, then back`}
            style={{ padding: "12px 16px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 14, cursor: saving ? "wait" : "pointer" }}>⏰ Later</button>
          {canRenew && <button type="button" onClick={renewIt} disabled={renewing || saving} title="Back on Etsy as it is, now ($0.20), with nothing for the team to do"
            style={{ flex: 1, padding: "12px 16px", borderRadius: 10, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 14, cursor: renewing ? "wait" : "pointer" }}>
            {renewing ? "Renewing…" : row.state === "expired" ? "Renew now" : "Keep it up"}</button>}
          <button type="button" onClick={done} disabled={saving}
            style={{ flex: 1, padding: "12px 16px", borderRadius: 10, fontWeight: 800, fontSize: 14, cursor: saving ? "wait" : "pointer",
              ...(canRenew ? { border: `1px solid ${C.border}`, background: C.surface, color: C.ink } : { border: "none", background: C.ink, color: "#FAF0DC" }) }}>
            {saving ? "Saving…" : d.skip ? "Done, next ›" : "Give to team, next ›"}</button>
        </div>
      )}
      {plan && <div style={{ fontSize: 11, color: phone ? "rgba(255,255,255,.5)" : C.inkFaint }}>{plan.verdict === "later" ? "Put off" : "Saved"} {new Date(plan.at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}{plan.by ? ` by ${plan.by}` : ""}</div>}
    </div>
  );

  if (phone) return (
    <div onTouchStart={onTouchStart} onTouchEnd={onTouchEnd} style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", color: "#fff", touchAction: "none" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "calc(env(safe-area-inset-top) + 8px) 12px 8px" }}>
        <button type="button" onClick={onClose} aria-label="Close" style={{ border: "none", background: "rgba(255,255,255,.12)", color: "#fff", borderRadius: 20, width: 34, height: 34, fontSize: 16, fontWeight: 800 }}>✕</button>
        <span style={{ flex: 1, fontSize: 12.5, color: "rgba(255,255,255,.75)", textAlign: "right" }}>{counter}</span>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>{photo}</div>
      <div style={{ padding: "12px 12px calc(env(safe-area-inset-bottom) + 12px)", background: "linear-gradient(transparent, rgba(0,0,0,.35) 12px)" }}>{panel}</div>
    </div>
  );
  return (
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 14, padding: 18, display: "flex", gap: 22, maxWidth: 1000, margin: "0 auto" }}>
      <div style={{ flex: "0 0 50%", minWidth: 0, height: "68vh", background: "#111", borderRadius: 10, overflow: "hidden" }}>{photo}</div>
      <div style={{ flex: 1, minWidth: 0 }}>{panel}</div>
    </div>
  );
}
