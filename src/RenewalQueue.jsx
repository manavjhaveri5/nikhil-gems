/* Etsy listings that have come off the shop, and the ones about to: one at a
   time, with what each has done — how long it's been up, what it has sold
   over its life and lately, how many people favourited it — and a suggestion,
   so renewing is a decision rather than a reflex. Renew goes through the same
   listing steps as a new piece (where it goes, its stock card, prices, then
   publish), so it goes back up checked and tied to its stock. Skip is
   remembered, so a piece passed over once doesn't keep coming back.
   What each listing cost comes from Etsy's payment ledger: its listing and
   renewal fees, the fees on its sales, what the sales came to, and so what
   each four months on the shop has been worth. Pieces like it that sold —
   same stone and shape, near its price — say whether a listing that hasn't
   sold yet is still worth a term. */
import { useEffect, useMemo, useRef, useState } from "react";
import { C, FI, mob } from "./lmTheme.js";
import { loadK, loadKFresh, upsertItemK, deleteItemK } from "./utils.js";
import { uploadToStorage } from "./storageUtils.js";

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
/* A "don't renew" with a note is work for Madiha (delete it if it isn't in
   stock, move it to trade…): it stays on her list until she marks it done. */
const task = p => p?.verdict === "skip" && !!p.note && !p.done;
const remark = p => p?.verdict === "renew" || task(p);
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

export default function RenewalQueue({ listings = [], stock = [], getToken, onRenew, showToast, who = "", onCount }) {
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
  const [view, setView] = useState("expired");      // expired | ending | skipped | renewed
  const [sort, setSort] = useState("recent");       // recent | best
  const [only, setOnlyRaw] = useState("all");       // all | planned | unreviewed | renew | maybe | skip
  // Once someone picks a filter, the default below leaves it alone.
  const picked = useRef(false);
  const setOnly = v => { picked.current = true; setOnlyRaw(v); };
  const [shown, setShown] = useState(PAGE);
  const [q, setQ] = useState("");                   // search: title, SKU, stock card or listing id
  const [opening, setOpening] = useState("");
  const [plans, setPlans] = useState([]);
  const [review, setReview] = useState(null);       // { list: the cards as they stood, i }
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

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
      const d = await etsyFetch(`/api/etsy?action=renewal_queue&_=${Date.now()}`);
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
    return upsertItemK(RENEWALS_KEY, item, { prepend: true });
  };
  const skip = async row => {
    try { await record({ id: row.id, decision: "skip", at: new Date().toISOString(), by: who, title: row.title, ends: row.ends }); }
    catch (e) {
      setDecisions(list => list.filter(x => String(x.id) !== row.id));
      showToast?.(`⚠ Couldn't save the skip: ${e.message}`);
    }
  };
  const planById = useMemo(() => new Map(plans.map(p => [String(p.id), p])), [plans]);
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
  const patchPlan = async (plan, patch) => {
    const item = { ...plan, ...patch };
    setPlans(list => list.map(x => String(x.id) === String(plan.id) ? item : x));
    try { await upsertItemK(PLANS_KEY, item); } catch (e) { showToast?.(`⚠ Couldn't save: ${e.message}`); }
  };
  /* Saved straight away, one piece at a time. A "not worth it" files the skip
     too; changing it back to "worth it" takes that skip away again. */
  const savePlan = async (row, p) => {
    const item = { id: row.id, verdict: p.verdict, price: +p.price > 0 ? Math.round(+p.price) : 0, reprice: !!p.reprice || +p.price > 0,
      reshoot: !!p.reshoot, shootPhoto: !!p.reshoot && p.shootPhoto !== false, shootVideo: !!p.reshoot && p.shootVideo !== false, link: !!p.link, dims: !!p.dims, note: String(p.note || "").trim(), by: who, at: new Date().toISOString(), title: row.title,
      ...(p.verdict === "later" ? { until: new Date(Date.now() + LATER_DAYS * 86400000).toISOString() } : {}) };
    const was = plans;
    setPlans(list => [item, ...list.filter(x => String(x.id) !== String(row.id))]);
    try {
      await upsertItemK(PLANS_KEY, item, { prepend: true });
      if (item.verdict === "skip") await record({ id: row.id, decision: "skip", at: item.at, by: who, title: row.title, ends: row.ends, note: item.note });
      else if (decided.get(row.id)?.decision === "skip") await unskip(row.id);
    } catch (e) {
      setPlans(was);
      showToast?.(`⚠ Couldn't save the plan: ${e.message}`);
      throw e;
    }
  };
  // Madiha has done what the note asked: off her list, the skip stays.
  const taskDone = async plan => {
    const item = { ...plan, done: true, doneBy: who, doneAt: new Date().toISOString() };
    const was = plans;
    setPlans(list => list.map(x => String(x.id) === String(plan.id) ? item : x));
    try { await upsertItemK(PLANS_KEY, item); }
    catch (e) { setPlans(was); showToast?.(`⚠ Couldn't save: ${e.message}`); }
  };
  const unskip = async id => {
    const was = decisions;
    setDecisions(list => list.filter(x => String(x.id) !== String(id)));
    try { await deleteItemK(RENEWALS_KEY, String(id)); }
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
  const open = row => (!decided.has(row.id) || task(planById.get(row.id))) && !doneHere(row) && !movedToEE(row);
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
  const work = view === "expired" || view === "ending" ? lists[view] : [];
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
  const planned = judged.filter(j => remark(j.plan)).length;
  /* Madiha (anyone but the one who wrote the remarks) opens straight onto the
     listings Manav has remarked on, so she can just work down them. */
  useEffect(() => {
    if (!picked.current && planned && plans.some(p => remark(p) && p.by && p.by !== who)) setOnlyRaw("planned");
  }, [planned, plans, who]);
  const unreviewed = judged.filter(j => !reviewed(j.plan)).length;
  const counts = judged.reduce((m, j) => (m[j.v] = (m[j.v] || 0) + 1, m), {});
  // Recent sales count most, but a listing that has sold for years isn't buried under one good month.
  const rank = j => (j.st?.u120 || 0) * 1000 + (j.st?.u365 || 0) * 100 + (j.st?.units || 0) * 10 + (j.row.favs || 0) / 10;
  // Every word must appear somewhere: title, Etsy id, SKU, stock card, ERP title.
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = (...v) => !terms.length || (h => terms.every(t => h.includes(t)))(v.filter(Boolean).join(" ").toLowerCase());
  const visible = judged
    .filter(j => only === "all" || (only === "planned" ? remark(j.plan) : only === "unreviewed" ? !reviewed(j.plan) : j.v === only))
    .filter(j => hits(unescape(j.row.title || ""), j.row.id, j.row.sku, j.card?.sku, j.card?.material, j.card?.location, j.erp?.title, j.erp?.material))
    .sort((a, b) => sort === "best" ? rank(b) - rank(a) || b.row.ends - a.row.ends
      : view === "ending" ? a.row.ends - b.row.ends : b.row.ends - a.row.ends);

  const flight = useRef(false);
  const [busy, setBusy] = useState("");   // "" | "stats" | "ledger" | "briefs"
  // Pictures of the similar pieces on screen: one listing_brief call for up to a hundred.
  const briefIds = [...new Set(visible.slice(0, shown).flatMap(j => (j.sim?.items || []).map(x => x.lid)))].filter(id => !briefs[id]);
  useEffect(() => {
    if (!ready || flight.current) return;
    const onScreen = new Set(work.slice(0, shown).map(r => r.id));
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

  const renew = async (j, mode) => {
    setOpening(j.row.id);
    try {
      const out = await onRenew(j.row, mode, j.plan);
      if (out?.gone) dropGone(j.row.id);
    }
    catch (e) { showToast?.(`⚠ Couldn't open it: ${e.message}`, 8000); }
    if (alive.current) setOpening("");
  };

  const chip = (key, label, n) => (
    <button key={key} type="button" onClick={() => { setView(key); setShown(PAGE); setOnly("all"); }}
      style={{ padding: "7px 13px", borderRadius: 20, fontSize: 12.5, fontWeight: view === key ? 800 : 600, cursor: "pointer", whiteSpace: "nowrap",
        border: `1.5px solid ${view === key ? C.ink : C.border}`, background: view === key ? C.ink : C.surface, color: view === key ? "#FAF0DC" : C.ink }}>
      {label}{n != null ? ` · ${n}` : ""}
    </button>
  );
  const small = { fontSize: 11.5, color: C.inkFaint };
  const pill = (active, onClick, children) => (
    <button type="button" onClick={onClick} style={{ border: "none", background: active ? C.card : "transparent", color: active ? C.ink : C.inkMid, fontWeight: active ? 800 : 600, fontSize: 12, padding: "5px 10px", borderRadius: 7, cursor: "pointer" }}>{children}</button>
  );

  const statsRead = work.length - missing.length;
  const adsLast = ledger[kNow - 1] && !ledger[kNow - 1].error ? ledger[kNow - 1].ads : null;
  // Manav's remarks: Madiha's to-do list, with none of the analysis around it.
  const simple = only === "planned" && (view === "expired" || view === "ending");

  return (
    <div>
      {/* heading */}
      <div style={{ display: "flex", alignItems: "flex-end", gap: 12, flexWrap: "wrap", marginBottom: 12 }}>
        <div style={{ flex: 1, minWidth: 240 }}>
          <div style={{ fontFamily: serif, fontSize: 28, color: C.ink, lineHeight: 1.1 }}>Renew on Etsy</div>
          {!simple && <div style={{ fontSize: 12.5, color: C.inkMid, marginTop: 4, lineHeight: 1.5 }}>
            An Etsy listing runs four months. Renewing an expired one costs ${RENEW_USD.toFixed(2)} and puts it back for another four — it goes through the listing steps first, so it's checked and tied to its stock card.
            {" "}For one about to end, Renew turns on auto-renew so Etsy renews it when it ends.
          </div>}
        </div>
        <div style={{ ...small, textAlign: "right" }}>
          {loading ? "Reading Etsy…" : loadedAt ? `Read ${nowMs - loadedAt < 3600000 ? `${Math.max(1, Math.round((nowMs - loadedAt) / 60000))} min` : `${Math.round((nowMs - loadedAt) / 3600000)} h`} ago` : ""}
          {" "}<button type="button" onClick={() => loadQueue(true)} disabled={loading} style={{ marginLeft: 6, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, borderRadius: 7, padding: "5px 10px", fontSize: 12, fontWeight: 700, cursor: loading ? "wait" : "pointer" }}>↻ Refresh</button>
        </div>
      </div>

      {err && <div style={{ background: C.redBg, color: C.red, borderRadius: 10, padding: "10px 14px", fontSize: 13, marginBottom: 12 }}>⚠ Couldn't read the listings from Etsy — {err}</div>}
      {!data && loading && <div style={{ padding: 40, textAlign: "center", color: C.inkMid, fontSize: 13 }}>Reading expired and ending listings from Etsy… (a few seconds)</div>}

      {data && <>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
          {chip("expired", "Expired", lists.expired.length)}
          {chip("ending", `Ending in ${data.days} days`, lists.ending.length)}
          {chip("skipped", "Skipped", lists.skipped.length)}
          {chip("renewed", "Renewed", lists.renewed.length)}
          <div style={{ flex: 1 }} />
          <input value={q} onChange={e => { setQ(e.target.value); setShown(PAGE); }} placeholder="Search title, SKU, stone…"
            style={{ ...FI(), width: 230, fontSize: 12.5, padding: "6px 12px", borderRadius: 20 }} />
        </div>
        {q && (view === "expired" || view === "ending") && <div style={{ ...small, marginBottom: 8 }}>{visible.length} match{visible.length === 1 ? "" : "es"} for “{q}” <button type="button" onClick={() => setQ("")} style={{ border: "none", background: "none", color: C.blue, cursor: "pointer", fontSize: 12, padding: 0 }}>clear</button></div>}

        {(view === "expired" || view === "ending") && review && (
          <Review list={review.list} i={review.i} planById={planById} usdRate={usdRate} nowMs={nowMs}
            onSave={savePlan} onMove={i => setReview(r => ({ ...r, i }))} onClose={() => setReview(null)} loadPhotos={loadPhotos} deletePhoto={deletePhoto} showToast={showToast} />
        )}

        {simple && !review && <>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 12 }}>
            <div style={{ fontSize: 17, fontWeight: 800, color: C.ink }}>📋 Manav's remarks · {visible.length} to do</div>
            <div style={{ flex: 1 }} />
            <button type="button" onClick={() => setOnly("all")} style={{ border: "none", background: "none", color: C.inkMid, fontSize: 12.5, cursor: "pointer", textDecoration: "underline" }}>Show everything</button>
          </div>
          {!visible.length && <div style={{ padding: 36, textAlign: "center", color: C.inkMid, fontSize: 14 }}>Nothing left to do. 🎉</div>}
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {visible.slice(0, shown).map(j => <TaskCard key={j.row.id} j={j} opening={opening === j.row.id} onRenew={() => renew(j)} onEdit={() => renew(j, "edit")} onTaskDone={() => taskDone(j.plan)} who={who} showToast={showToast}
              onUpload={(o, step) => uploadMedia(j.row, o, step)} onDims={d => setDims(j.row, d)} onPatch={p => patchPlan(j.plan, p)} />)}
          </div>
          {visible.length > shown && <button type="button" onClick={() => setShown(n => n + PAGE)}
            style={{ display: "block", margin: "14px auto 0", border: `1px solid ${C.border}`, background: C.surface, color: C.ink, borderRadius: 9, padding: "10px 18px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
            Show {Math.min(PAGE, visible.length - shown)} more</button>}
        </>}

        {(view === "expired" || view === "ending") && !review && !simple && <>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
            <button type="button" disabled={!visible.length}
              onClick={() => { const list = visible.filter(j => !resting(j.plan)); const first = list.findIndex(j => !reviewed(j.plan)); setReview({ list, i: first < 0 ? 0 : first }); }}
              style={{ padding: "9px 16px", borderRadius: 9, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 13, cursor: visible.length ? "pointer" : "default" }}>
              ▶ Review one by one</button>
            <span style={small}>{visible.length} in this order · {unreviewed} not reviewed yet · {planned} planned to renew</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
            <span style={{ ...small, marginRight: 2 }}>Show</span>
            {pill(only === "all", () => setOnly("all"), `All ${work.length}`)}
            {pill(only === "planned", () => setOnly("planned"), `📋 Manav's remarks ${planned}`)}
            {pill(only === "unreviewed", () => setOnly("unreviewed"), `Not reviewed ${unreviewed}`)}
            <span style={{ ...small, margin: "0 2px 0 6px" }}>Suggested</span>
            {pill(only === "renew", () => setOnly("renew"), `Renew ${counts.renew || 0}`)}
            {pill(only === "maybe", () => setOnly("maybe"), `Maybe ${counts.maybe || 0}`)}
            {pill(only === "skip", () => setOnly("skip"), `Skip ${counts.skip || 0}`)}
            <div style={{ flex: 1 }} />
            <span style={{ ...small, marginRight: 2 }}>Order</span>
            {pill(sort === "recent", () => setSort("recent"), view === "ending" ? "Ending soonest" : "Ended most recently")}
            {pill(sort === "best", () => setSort("best"), "Best sellers first")}
          </div>
          {statsErr && <div style={{ background: C.amberBg, color: C.amber, borderRadius: 10, padding: "8px 12px", fontSize: 12.5, marginBottom: 10 }}>
            ⚠ Sales stopped loading — {statsErr} <button type="button" onClick={() => setStatsErr("")} style={{ marginLeft: 6, border: "none", background: "none", color: C.ink, fontWeight: 800, cursor: "pointer", textDecoration: "underline" }}>Try again</button>
          </div>}
          {ledgerErr && <div style={{ background: C.amberBg, color: C.amber, borderRadius: 10, padding: "8px 12px", fontSize: 12.5, marginBottom: 10 }}>
            ⚠ Fees stopped loading — {ledgerErr} <button type="button" onClick={() => setLedgerErr("")} style={{ marginLeft: 6, border: "none", background: "none", color: C.ink, fontWeight: 800, cursor: "pointer", textDecoration: "underline" }}>Try again</button>
          </div>}

          {!visible.length && <div style={{ padding: 36, textAlign: "center", color: C.inkMid, fontSize: 13 }}>
            {work.length ? "Nothing with that suggestion." : view === "expired" ? "Nothing expired to look at." : "Nothing ending without auto-renew."}
          </div>}

          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {visible.slice(0, shown).map(j => <Row key={j.row.id} j={j} nowMs={nowMs} fee={idx.fee} usdRate={usdRate} briefs={briefs} simReady={simReady} opening={opening === j.row.id} onRenew={() => renew(j)} onEdit={() => renew(j, "edit")} onSkip={() => skip(j.row)} onTaskDone={() => taskDone(j.plan)} />)}
          </div>
          {visible.length > shown && <button type="button" onClick={() => setShown(n => n + PAGE)}
            style={{ display: "block", margin: "14px auto 0", border: `1px solid ${C.border}`, background: C.surface, color: C.ink, borderRadius: 9, padding: "10px 18px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
            Show {Math.min(PAGE, visible.length - shown)} more · {visible.length - shown} left</button>}
        </>}

        {(view === "skipped" || view === "renewed") && (
          <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12 }}>
            {!lists[view].length && <div style={{ padding: 24, textAlign: "center", color: C.inkMid, fontSize: 13 }}>{view === "skipped" ? "Nothing skipped." : "Nothing renewed from here yet."}</div>}
            {lists[view].filter(d => { const r = rowById.get(String(d.id)); return hits(unescape(d.title || r?.title || ""), d.id, r?.sku); }).map((d, i) => {
              const row = rowById.get(String(d.id));
              return (
                <div key={d.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "11px 14px", borderTop: i ? `1px solid ${C.border}` : "none" }}>
                  {row?.img ? <img src={row.img} alt="" style={{ width: 40, height: 40, borderRadius: 7, objectFit: "cover", flex: "none" }} /> : <div style={{ width: 40, height: 40, borderRadius: 7, background: C.card, flex: "none" }} />}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <a href={row?.url || `https://www.etsy.com/listing/${d.id}`} target="_blank" rel="noreferrer" style={{ fontSize: 13.5, fontWeight: 700, color: C.ink, textDecoration: "none", display: "block", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{unescape(d.title || row?.title || d.id)}</a>
                    <div style={small}>{view === "skipped" ? "Skipped" : "Renewed"} {new Date(d.at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}{d.by ? ` by ${d.by}` : ""}{row ? ` · ${row.state === "expired" ? `ended ${when(row.ends)}` : `ends ${when(row.ends)}`}` : ""}</div>
                    {d.note && <div style={{ fontSize: 12, color: C.ink, marginTop: 2 }}>“{d.note}”</div>}
                  </div>
                  {view === "skipped" && <button type="button" onClick={() => unskip(d.id)} style={{ border: `1px solid ${C.border}`, background: C.surface, color: C.ink, borderRadius: 8, padding: "6px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap" }}>Back to the queue</button>}
                </div>
              );
            })}
          </div>
        )}
      </>}
    </div>
  );
}

function Row({ j, nowMs, fee, usdRate, briefs, simReady, opening, onRenew, onEdit, onSkip, onTaskDone }) {
  const { row, st, card, erp, e, sim, o, simIn, itemIn, v, why, plan } = j;
  const phone = mob();
  const tone = TONE[v] || TONE[""];
  const planned = remark(plan), todo = task(plan);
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
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderLeft: `3px solid ${planned ? C.blue : tone.fg}`, borderRadius: 12, padding: phone ? 12 : "12px 16px" }}>
      {planned && <PlanNote plan={plan} price={row.price} />}
      {resting(plan) && <div style={{ fontSize: 12, color: C.inkMid, marginBottom: 8 }}>⏰ {byName(plan.by)} will look again from {new Date(plan.until).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}{plan.note ? ` · “${plan.note}”` : ""}</div>}
      <div style={{ display: "flex", gap: 14, flexDirection: phone ? "column" : "row", alignItems: phone ? "stretch" : "center" }}>
      <div style={{ display: "flex", gap: 12, flex: 1, minWidth: 0 }}>
        <a href={row.url} target="_blank" rel="noreferrer" style={{ flex: "none" }}>
          {row.img ? <img src={row.img} alt="" style={{ width: 76, height: 76, borderRadius: 9, objectFit: "cover", background: C.card }} />
            : <div style={{ width: 76, height: 76, borderRadius: 9, background: C.card }} />}
        </a>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: 11, fontWeight: 800, letterSpacing: ".04em", color: tone.fg, background: tone.bg, borderRadius: 6, padding: "2px 8px", flex: "none" }}>{tone.label}</span>
            <span style={{ fontSize: 12, color: v ? C.ink : C.inkFaint, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{why}</span>
          </div>
          <a href={row.url} target="_blank" rel="noreferrer" style={{ display: "block", fontSize: 14, fontWeight: 700, color: C.ink, textDecoration: "none", marginTop: 5, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{unescape(row.title)}</a>
          <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 3 }}>
            {expired ? `Ended ${ago(nowMs - row.ends * 1000)}` : row.ends * 1000 - nowMs < DAY ? "Ends today" : `Ends in ${span(row.ends * 1000 - nowMs)}`}
            {` · ${inr(row.price)}${row.variations ? " and up" : ""} · ${row.qty} left`}
            {renewedBefore ? ` · last renewed ${when(row.renewed)}` : ""}
            {` · ♥ ${row.favs}${expired ? "" : ` · ${row.views ?? "—"} views`}`}
            {e?.covered && e.terms ? ` · on sale ${months(e.liveDays)} of ${months(e.spanDays)}` : ""}
            {e && !e.covered ? ` · fees counted${since} — listed before that` : ""}
          </div>
          <div style={{ fontSize: 11.5, marginTop: 3, color: card ? C.inkMid : C.amber, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {card ? `📦 ${card.sku || card.material || "Stock card"} · ${card.qty || 0} ${card.unit || ""}${+card.qty2 ? ` / ${card.qty2} ${card.unit2 || ""}` : ""}${card.location ? ` · 📍 ${card.location}` : ""}`
              : erp ? "In the ERP, not tied to a stock card — the steps ask for it" : "Not in the ERP yet — the steps tie it to its stock card"}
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
      <div style={{ display: "flex", gap: 8, flexDirection: phone ? "row" : "column", flex: "none", width: phone ? "100%" : 128 }}>
        {todo ? <button type="button" onClick={onTaskDone} title="Done what the note asks; it leaves this list and stays skipped"
          style={{ flex: 1, padding: "10px 12px", borderRadius: 9, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 13, cursor: "pointer" }}>✓ Task done</button> : <>
        <button type="button" onClick={onRenew} disabled={opening} title="The listing steps: renew on Etsy, and tick EarthEditions, eBay, the store or trade to list it there too"
          style={{ flex: 1, padding: "10px 12px", borderRadius: 9, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 13, cursor: opening ? "wait" : "pointer" }}>
          {opening ? "Opening…" : expired ? "Renew / list →" : "Keep it up →"}</button>
        <button type="button" onClick={onEdit} disabled={opening} title="Open the piece in Listing Manager to edit it"
          style={{ flex: 1, padding: "9px 12px", borderRadius: 9, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 12.5, cursor: opening ? "wait" : "pointer" }}>Edit</button>
        <button type="button" onClick={onSkip}
          style={{ flex: 1, padding: "9px 12px", borderRadius: 9, border: `1px solid ${C.border}`, background: C.surface, color: C.inkMid, fontWeight: 700, fontSize: 12.5, cursor: "pointer" }}>Skip</button></>}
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
// What Manav asked for on this piece, above its card in the list.
function PlanNote({ plan, price }) {
  const bits = [
    plan.link && "📦 link or make its stock card",
    plan.dims && "📐 add its dimensions",
    plan.reshoot && `☀️ reshoot ${shootWhat(plan)} in sunlight`,
    (plan.reprice || plan.price) && `💰 reprice${plan.price ? ` to ${inr(plan.price)}${+price > 0 && Math.round(+price) !== plan.price ? ` (now ${inr(price)})` : ""}` : ""}`,
  ].filter(Boolean);
  return (
    <div style={{ background: C.blueBg, color: C.ink, borderRadius: 8, padding: "7px 10px", fontSize: 12.5, marginBottom: 10, lineHeight: 1.45 }}>
      <b>📋 {byName(plan.by)}:</b> {plan.verdict === "skip" ? "✕ don't renew" : bits.length ? bits.join(" · ") : "renew as it is"}
      {plan.note && <span> · “{plan.note}”</span>}
    </div>
  );
}

/* One of Manav's remarks as Madiha's to-do: the piece, where it is, what to
   do to it, his note, and one button to start. Nothing else. */
/* The reshoot and the size, done on the card: new photos and the video go
   straight onto the Etsy listing, the measured size into its dimension fields
   (and the description, when that gives none). Each is noted on the remark. */
function TaskTools({ plan, repeat, who, showToast, onUpload, onDims, onPatch }) {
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
  const inp = { width: phone ? 58 : 70, padding: "8px 8px", borderRadius: 8, border: `1px solid ${C.border}`, fontSize: 14, background: C.surface, color: C.ink };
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
      {(wantPhotos || wantVideo) && <div style={box}>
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
      {plan.dims && <div style={box}>
        <div style={{ fontWeight: 800, marginBottom: 6 }}>📐 Size{plan.dimsSet && <span style={{ fontWeight: 600, color: C.green || C.blue }}> · ✓ {plan.dimsSet} on Etsy</span>}</div>
        <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
          {[[false, "Exact piece"], [true, "Repeatable · from–to"]].map(([v, t]) => <button key={t} type="button" onClick={() => setRange(v)}
            style={{ padding: "5px 10px", borderRadius: 99, fontSize: 12, fontWeight: 700, cursor: "pointer", border: `1px solid ${range === v ? C.ink : C.border}`, background: range === v ? C.ink : C.surface, color: range === v ? "#FAF0DC" : C.ink }}>{t}</button>)}
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          {["length", "width", "height"].map((k, n) => <span key={k} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            {n > 0 && <span style={{ color: C.inkFaint }}>×</span>}
            <input style={inp} inputMode="decimal" placeholder={k[0].toUpperCase() + k.slice(1) + (range ? " from" : "")} value={dm[k]} onChange={e => setDm(x => ({ ...x, [k]: e.target.value }))} />
            {range && <>–<input style={inp} inputMode="decimal" placeholder="to" value={dm[k + "To"]} onChange={e => setDm(x => ({ ...x, [k + "To"]: e.target.value }))} /></>}
          </span>)}
          <select value={dm.unit} onChange={e => setDm(x => ({ ...x, unit: e.target.value }))} style={{ ...inp, width: "auto" }}>
            <option value="mm">mm</option><option value="cm">cm</option><option value="in">in</option></select>
          <button type="button" disabled={!!busy || !(+dm.length > 0 && +dm.width > 0)} onClick={saveDims} style={{ ...go, opacity: +dm.length > 0 && +dm.width > 0 ? 1 : 0.4 }}>{busy === "Saving the size…" ? busy : "Save size"}</button>
        </div>
      </div>}
      {err && <div style={{ marginTop: 6, color: C.red, fontSize: 12.5 }}>⚠ {err}</div>}
    </div>
  );
}

function TaskCard({ j, opening, onRenew, onEdit, onTaskDone, who, showToast, onUpload, onDims, onPatch }) {
  const { row, card, plan } = j;
  const phone = mob();
  const todo = task(plan);
  const steps = todo ? [] : [
    plan.link && "📦 Link or make its stock card",
    plan.reshoot && `☀️ Reshoot ${shootWhat(plan)} in sunlight`,
    plan.dims && "📐 Add its dimensions",
    (plan.reprice || plan.price) && `💰 Reprice${plan.price ? ` to ${inr(plan.price)} (now ${inr(row.price)})` : ""}`,
    "🔁 Renew it",
  ].filter(Boolean);
  const where = card ? [card.sku || card.material, card.location && `📍 ${card.location}`].filter(Boolean).join(" · ") : "No stock card";
  const btn = (primary) => ({ padding: "11px 16px", borderRadius: 10, fontWeight: 800, fontSize: 14, cursor: opening ? "wait" : "pointer",
    border: primary ? "none" : `1px solid ${C.border}`, background: primary ? C.ink : C.surface, color: primary ? "#FAF0DC" : C.ink });
  return (
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderLeft: `4px solid ${todo ? C.red : C.blue}`, borderRadius: 12, padding: phone ? 12 : 16,
      display: "flex", gap: 14, flexDirection: phone ? "column" : "row", alignItems: phone ? "stretch" : "center" }}>
      <div style={{ display: "flex", gap: 12, flex: 1, minWidth: 0 }}>
        <a href={row.url} target="_blank" rel="noreferrer" style={{ flex: "none" }}>
          {row.img ? <img src={row.img} alt="" style={{ width: 84, height: 84, borderRadius: 9, objectFit: "cover", display: "block" }} />
            : <div style={{ width: 84, height: 84, borderRadius: 9, background: C.card }} />}
        </a>
        <div style={{ minWidth: 0, flex: 1 }}>
          <a href={row.url} target="_blank" rel="noreferrer" style={{ fontSize: 15, fontWeight: 800, color: C.ink, textDecoration: "none", lineHeight: 1.3,
            display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{unescape(row.title)}</a>
          <div style={{ fontSize: 12.5, color: card ? C.inkMid : C.amber, marginTop: 3 }}>{where} · {inr(row.price)}</div>
          <div style={{ marginTop: 8, fontSize: 14, color: C.ink, lineHeight: 1.6 }}>
            {todo ? <div style={{ fontWeight: 700, color: C.red }}>✕ Don't renew</div> : steps.map(t => <div key={t}>{t}</div>)}
            {plan.note && <div style={{ marginTop: 4, padding: "6px 10px", background: C.blueBg, borderRadius: 8 }}>💬 “{plan.note}” <span style={{ color: C.inkFaint, fontSize: 12 }}>— {byName(plan.by)}</span></div>}
          </div>
          {!todo && (plan.reshoot || plan.dims) && <TaskTools plan={plan} repeat={+row.qty > 1} who={who} showToast={showToast} onUpload={onUpload} onDims={onDims} onPatch={onPatch} />}
        </div>
      </div>
      <div style={{ display: "flex", gap: 8, flexDirection: phone ? "row" : "column", flex: "none", width: phone ? "100%" : 150 }}>
        {todo ? <button type="button" onClick={onTaskDone} style={{ ...btn(true), flex: 1 }}>✓ Done</button>
          : <button type="button" onClick={onRenew} disabled={opening} style={{ ...btn(true), flex: 1 }}>{opening ? "Opening…" : "Start →"}</button>}
        <button type="button" onClick={onEdit} disabled={opening} style={{ ...btn(false), flex: 1 }}>Edit</button>
      </div>
    </div>
  );
}

/* Manav's review, one piece at a time in the list's order. On a phone it fills
   the screen like reels: swipe up when done (it saves) for the next piece,
   down to go back, tap the right or left of the photo for its other photos.
   Four marks — stock card, reshoot, reprice, skip — and a comment, which
   Madiha works from. Swiping past a piece with nothing marked saves it as
   "renew as it is", so every piece looked at counts as reviewed. */
function Review({ list, i, planById, usdRate, nowMs, onSave, onMove, onClose, loadPhotos, deletePhoto, showToast }) {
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
        <div style={{ fontSize: 13, color: C.inkMid, margin: "6px 0 16px" }}>{done} reviewed. Your comments show on each card for Madiha; “Planned” lists the ones to renew.</div>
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
    loadPhotos={loadPhotos} deletePhoto={deletePhoto} showToast={showToast} onClose={onClose} onSave={p => onSave(j.row, p)} onPrev={i > 0 ? () => onMove(i - 1) : null} onNext={() => onMove(i + 1)} />;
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
    out.push({ label: p.label, state: STATE_WORD[v.status] || v.status || "listed", live: v.status === "active", price, url: v.url || "" });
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

function ReviewCard({ j, plan, usdRate, nowMs, phone, counter, loadPhotos, deletePhoto, showToast, onSave, onPrev, onNext, onClose }) {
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
        placeholder={`New price ₹ (now ${Math.round(+row.price || 0).toLocaleString("en-IN")}) — or leave for Madiha`} style={field} />}
      <textarea value={d.note} onChange={e => set({ note: e.target.value })} rows={phone ? 1 : 2} placeholder="Comment for Madiha" style={{ ...field, resize: "none" }} />
      {phone ? (
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ flex: 1, fontSize: 11.5, color: "rgba(255,255,255,.55)" }}>Swipe up for next · down to go back</span>
          <button type="button" onClick={later} disabled={saving} style={{ padding: "10px 12px", borderRadius: 20, border: "1px solid rgba(255,255,255,.3)", background: "transparent", color: "#fff", fontWeight: 700, fontSize: 13 }}>⏰ Later</button>
          <button type="button" onClick={done} disabled={saving} style={{ padding: "10px 16px", borderRadius: 20, border: "none", background: "#fff", color: "#111", fontWeight: 800, fontSize: 13.5 }}>{saving ? "Saving…" : "Done ↑"}</button>
        </div>
      ) : (
        <div style={{ display: "flex", gap: 10 }}>
          <button type="button" onClick={onPrev || undefined} disabled={!onPrev}
            style={{ padding: "12px 16px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: onPrev ? C.ink : C.inkFaint, fontWeight: 700, fontSize: 14, cursor: onPrev ? "pointer" : "default" }}>‹ Back</button>
          <button type="button" onClick={later} disabled={saving} title={`Out of your review for ${LATER_DAYS} days, then back`}
            style={{ padding: "12px 16px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 14, cursor: saving ? "wait" : "pointer" }}>⏰ Later</button>
          <button type="button" onClick={done} disabled={saving}
            style={{ flex: 1, padding: "12px 16px", borderRadius: 10, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 14, cursor: saving ? "wait" : "pointer" }}>
            {saving ? "Saving…" : "Done, next ›"}</button>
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
