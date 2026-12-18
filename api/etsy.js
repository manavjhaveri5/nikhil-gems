import { requireUser, hasStoreSecret, cronKeyOk, adminClient } from "../lib/auth.js";
import { getEtsyAccessToken, etsyAuthHandler, etsyShop, etsyApiKey, withEtsyShop, shopKeyOf } from "../lib/etsy-auth.js";
import { etsySafe, etsySafeTags } from "../lib/etsyWords.js";

export const maxDuration = 45; // Vercel Pro: allow up to 45s for multi-page listing fetches

/* ── Shared answers ─────────────────────────────────────────────────────────
   Etsy allows each shop's app 5,000 calls a day. The home page's sales and
   listings numbers and the Renew tab's per-listing sales were each read by
   every device and tab on its own clock — the home page alone, left open,
   cost ~1,500 calls a day per screen — and on 16 Nov the allowance ran out by
   mid-afternoon, so orders couldn't be marked shipped. An answer is now kept
   in Supabase and handed to every screen until it is stale, so Etsy is asked
   once, not once per device. A failure to read or keep it never blocks the
   live answer. */
const sharedKey = name => `etsy-shared:${etsyShop().key}:${name}`;
async function sharedGet(name) {
  try {
    const { data } = await adminClient().from("app_data").select("value").eq("key", sharedKey(name)).maybeSingle();
    const v = typeof data?.value === "string" ? JSON.parse(data.value) : data?.value;
    return v && v.at ? v : null;
  } catch { return null; }
}
async function sharedPut(name, value) {
  try { await adminClient().from("app_data").upsert({ key: sharedKey(name), value: { ...value, at: Date.now() } }); } catch {}
}
// Per-listing answers (the Renew tab's sales), one app_rows row per listing.
const STATS_ROWS = "etsy-renewal-stats";
async function sharedStats(ids) {
  try {
    const { data } = await adminClient().from("app_rows").select("data").eq("key", `${STATS_ROWS}:${etsyShop().key}`).eq("deleted", false).in("id", ids);
    return new Map((data || []).map(r => [String(r.data?.id), r.data]));
  } catch { return new Map(); }
}
async function keepStats(items) {
  if (!items.length) return;
  try { await adminClient().rpc("app_rows_apply", { p_key: `${STATS_ROWS}:${etsyShop().key}`, p_items: items, p_deletes: [] }); } catch {}
}

// Every request is for one Etsy shop (?shop= / X-Etsy-Shop); Atyahara unless it says otherwise.
export default function handler(req, res) {
  return withEtsyShop(shopKeyOf(req), () => etsyHandler(req, res));
}

async function etsyHandler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Etsy-Token, X-Etsy-Shop");
  if (req.method === "OPTIONS") return res.status(200).end();
  // /api/etsy-auth is rewritten here (vercel.json) so the Etsy OAuth redirect URI and
  // every existing /api/etsy-auth?action=… caller keep working, on one function
  // instead of two. Checked before this file's own `action` routing so the two
  // action namespaces can never collide.
  // Only the consent start and Etsy's own callback (?code=…, no action) are open;
  // get-session / refresh / invalidate hand out or drop the shop token.
  if (req.query?._oauth !== undefined) {
    if (req.query.action && req.query.action !== "start" && !(await requireUser(req, res))) return;
    return etsyAuthHandler(req, res);
  }
  if (req.method !== "GET" && req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  // Reviews for eartheditions.co, for the store's server only (store secret).
  // Text, stars and dates; nothing that names or links the Etsy shop.
  if (req.query?.action === "store_reviews") return hasStoreSecret(req) ? storeReviews(res) : res.status(401).json({ error: "Unauthorized" });
  // Raj's morning numbers (lib/raj.js) read insights with the cron key, no browser.
  const rajKeyed = req.query?.action === "insights" && await cronKeyOk(req, "raj");
  if (!rajKeyed && !(await requireUser(req, res))) return;

  // x-api-key must be keystring:sharedsecret for Etsy API v3
  const key = etsyApiKey();

  // Etsy token: prefer client-provided (frontend manages refresh lifecycle),
  // fall back to the stored one. Authorization carries the ERP session, not Etsy's.
  // The browser only ever holds Atyahara's token, so another shop always uses its stored login.
  const clientToken = etsyShop().key === "atyahara" ? req.headers["x-etsy-token"] || null : null;
  const token = clientToken || await getEtsyAccessToken();

  const defaultShopId = etsyShop().id;

  const readJsonish = async response => {
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { text, data };
  };

  const etsyMessage = data => data?.error || data?.message || data?.detail || data?.raw || "Etsy API error";

  if (!key) {
    return res.status(500).json({
      error: "ETSY_KEYSTRING / ETSY_API_KEY not set.",
      setup: "Add ETSY_KEYSTRING and ETSY_SHARED_SECRET to your env vars."
    });
  }

  const { action, shop_id, limit = "50", offset = "0", min_created, receipt_id, enrich = "true", enrich_limit = "150" } = req.query;
  const sid = shop_id || defaultShopId;

  // Public endpoints only need x-api-key. Authenticated endpoints also need Bearer.
  const pubHeaders  = { "x-api-key": key };
  const authHeaders = token
    ? { "x-api-key": key, Authorization: `Bearer ${token}` }
    : pubHeaders;

  try {
    // ── ping: verify API key (public endpoint) ─────────────────────────────────
    if (action === "ping") {
      const r = await fetch("https://openapi.etsy.com/v3/application/openapi-ping", { headers: pubHeaders });
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json({ ok: false, error: data.error || "Auth failed", details: data });
      return res.json({
        ok: true,
        api_key_valid: true,
        has_oauth_token: !!token,
        message: token
          ? "✓ API key valid + OAuth token present — ready to sync orders"
          : "✓ API key valid — but no OAuth token yet. Visit /api/etsy-auth?action=start to connect your shop",
        data
      });
    }

    if (!sid) return res.status(400).json({ error: "shop_id required (or set ETSY_SHOP_ID env var)" });

    // ── shop: fetch shop info (public) ─────────────────────────────────────────
    if (action === "shop") {
      const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}`, { headers: pubHeaders });
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json({ error: data.error || "Etsy API error", details: data });
      return res.json(data);
    }

    // ── orders: list paid receipts (requires OAuth) ────────────────────────────
    if (action === "orders") {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      if (!token) return res.status(401).json({
        error: "OAuth token required to read orders.",
        fix: "Visit /api/etsy-auth?action=start to authorize your shop."
      });
      const pageLimit = String(Math.min(100, Math.max(1, parseInt(limit, 10) || 100)));
      const fetchPage = async pageOffset => {
        const p = new URLSearchParams({
          was_paid: "true",
          limit: pageLimit,
          offset: String(pageOffset),
          sort_on: "created",
          sort_order: "desc",
        });
        p.append("includes[]", "Transactions");
        if (min_created) p.set("min_created", min_created);
        return fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/receipts?${p}`, { headers: authHeaders });
      };
      const first = await fetchPage(parseInt(offset, 10) || 0);
      const data = await first.json();
      if (!first.ok) return res.status(first.status).json({ error: data.error || "Etsy API error", details: data });
      const results = [...(data.results || [])];
      const count = data.count || results.length;
      const startOffset = parseInt(offset, 10) || 0;
      const maxPages = Math.min(10, Math.ceil(Math.max(0, count - startOffset) / (+pageLimit || 100)));
      for (let page = 1; page < maxPages; page++) {
        const r = await fetchPage(startOffset + page * (+pageLimit || 100));
        if (!r.ok) break;
        const d = await r.json();
        results.push(...(d.results || []));
        if (!d.results?.length) break;
      }
      if (String(enrich) !== "false") {
        const needsDetail = receipt => !receipt.buyer_email || !receipt.first_line || !receipt.transactions?.length;
        const detailTargets = results.filter(needsDetail).slice(0, Math.max(0, parseInt(enrich_limit, 10) || 150));
        const detailByReceiptId = {};
        const fetchDetail = async receipt => {
          try {
            const p = new URLSearchParams();
            p.append("includes[]", "Transactions");
            const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/receipts/${receipt.receipt_id}?${p}`, { headers: authHeaders });
            if (!r.ok) return;
            const d = await r.json();
            detailByReceiptId[String(receipt.receipt_id)] = d;
          } catch {}
        };
        for (let i = 0; i < detailTargets.length; i += 8) {
          await Promise.all(detailTargets.slice(i, i + 8).map(fetchDetail));
        }
        results.forEach((receipt, idx) => {
          const detail = detailByReceiptId[String(receipt.receipt_id)];
          if (!detail) return;
          results[idx] = {
            ...receipt,
            ...detail,
            transactions: detail.transactions?.length ? detail.transactions : receipt.transactions,
          };
        });
      }
      const listingIds = [...new Set(results.flatMap(receipt =>
        (receipt.transactions || [])
          .map(txn => txn?.listing_id)
          .filter(Boolean)
          .map(String)
      ))];
      const imageByListingId = {};
      // Fetch listing images via the BATCH endpoint (up to 100 listings, incl. sold_out, per
      // request). The old one-request-per-listing approach blew past Etsy's 10 req/sec rate limit,
      // so most image calls 429'd and orders showed no thumbnail. One batch call per 100 listings
      // stays well under the limit and is far faster.
      const fetchImageBatch = async ids => {
        try {
          const r = await fetch(`https://openapi.etsy.com/v3/application/listings/batch?listing_ids=${ids.join(",")}&includes=Images`, { headers: authHeaders });
          if (!r.ok) return;
          const d = await r.json();
          (d.results || []).forEach(listing => {
            const imgs = listing?.images || listing?.Images || [];
            const img = [...imgs].sort((a, b) => (a.rank || 0) - (b.rank || 0))[0];
            if (img) {
              imageByListingId[String(listing.listing_id)] = {
                url_570xN: img.url_570xN,
                url_fullxfull: img.url_fullxfull,
                url_170x135: img.url_170x135,
                url_75x75: img.url_75x75,
              };
            }
          });
        } catch {}
      };
      for (let i = 0; i < listingIds.length; i += 100) {
        await fetchImageBatch(listingIds.slice(i, i + 100));
      }
      results.forEach(receipt => {
        (receipt.transactions || []).forEach(txn => {
          const img = imageByListingId[String(txn?.listing_id || "")];
          if (img && !txn.image_data) txn.image_data = img;
        });
      });
      results.sort((a, b) =>
        (b.create_timestamp || b.creation_tsz || b.created_timestamp || b.update_timestamp || 0) -
        (a.create_timestamp || a.creation_tsz || a.created_timestamp || a.update_timestamp || 0)
      );
      return res.json({ ...data, count, results });
    }

    // ── pulse: the home page's Etsy numbers, in one compact call ───────────────
    // ?from=<unix s>      paid receipts created since then (the month-by-month trend)
    // &ads_from=<unix s>  ledger since then, for ad spend
    // Rows come back trimmed and undated-by-calendar: the browser buckets them into
    // its own days and months, so "today" means the same thing as on the screen.
    // Ad spend is read from the payment-account ledger, where Etsy Ads post as
    // `prolist` (a charge a day) and Offsite Ads as `offsite_ads_fee` (one per
    // attributed order). Refunds of either arrive positive, so they net off.
    if (action === "pulse") {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const nowS = Math.floor(Date.now() / 1000);
      const from = Math.max(nowS - 400 * 86400, parseInt(req.query.from, 10) || nowS - 62 * 86400);
      const adsFrom = Math.max(nowS - 93 * 86400, parseInt(req.query.ads_from, 10) || nowS - 62 * 86400);
      const money = m => m && m.amount != null ? (+m.amount || 0) / (+m.divisor || 100) : 0;
      // Shared for 15 minutes (2 when someone presses refresh), if it reaches back far enough.
      const kept = await sharedGet("pulse");
      if (kept?.body && kept.body.from <= from && kept.body.adsFrom <= adsFrom && Date.now() - kept.at < (req.query.fresh ? 2 : 15) * 60000)
        return res.json({ ...kept.body, shared_at: Math.floor(kept.at / 1000) });

      const { getJson, allPages } = etsyQueue(authHeaders);

      const receiptsP = allPages(offset => {
        const p = new URLSearchParams({ was_paid: "true", limit: "100", offset: String(offset), min_created: String(from), sort_on: "created", sort_order: "desc" });
        return `https://openapi.etsy.com/v3/application/shops/${sid}/receipts?${p}`;
      });
      // The ledger answers at most 31 days per request.
      const windows = [];
      for (let a = adsFrom; a < nowS; a += 30 * 86400) windows.push([a, Math.min(nowS + 60, a + 30 * 86400)]);
      const ledgerP = Promise.all(windows.map(([a, b]) => allPages(offset =>
        `https://openapi.etsy.com/v3/application/shops/${sid}/payment-account/ledger-entries?min_created=${a}&max_created=${b}&limit=100&offset=${offset}`
      ))).then(chunks => chunks.flat());

      const [rawReceipts, ledgerResult] = await Promise.all([receiptsP, ledgerP.then(rows => ({ rows }), e => ({ error: e.message }))]);

      const VOID = ["canceled", "cancelled", "fully refunded", "fully_refunded"];
      const unshippedListingIds = new Set();
      const seenReceipts = new Set();
      const receipts = [];
      for (const r of rawReceipts) {
        const id = String(r.receipt_id);
        if (seenReceipts.has(id)) continue;
        seenReceipts.add(id);
        const txns = r.transactions || [];
        const status = String(r.status || "").toLowerCase();
        const voided = VOID.includes(status);
        // Sales as Etsy counts them: items after coupons, plus shipping; the tax Etsy
        // collects on the buyer's behalf is not ours. Partial refunds come off.
        const refunded = (r.refunds || []).reduce((s, rf) => s + money(rf.amount), 0);
        const sales = money(r.grandtotal) - money(r.total_tax_cost) - money(r.total_vat_cost) - refunded;
        const row = {
          id,
          ts: +r.create_timestamp || +r.created_timestamp || 0,
          status,
          shipped: !!r.is_shipped,
          sales: voided ? 0 : Math.max(0, Number(sales.toFixed(2))),
          items: txns.reduce((s, t) => s + (+t.quantity || 1), 0) || 1,
          cur: r.grandtotal?.currency_code || "",
        };
        if (!row.shipped && !voided) {
          const shipBys = txns.map(t => +t.expected_ship_date || 0).filter(Boolean);
          row.buyer = r.name || "";
          row.country = r.country_iso || "";
          row.ship_by = shipBys.length ? Math.min(...shipBys) : 0;
          row.gift = !!r.is_gift;
          row.note = r.message_from_buyer ? String(r.message_from_buyer).slice(0, 140) : "";
          row.lines = txns.map(t => ({ title: t.title || "", qty: +t.quantity || 1, listing_id: t.listing_id ? String(t.listing_id) : "" }));
          row.lines.forEach(l => l.listing_id && unshippedListingIds.add(l.listing_id));
        }
        receipts.push(row);
      }

      // Thumbnails for the orders still to ship — one batch call covers them all.
      if (unshippedListingIds.size) {
        try {
          const ids = [...unshippedListingIds].slice(0, 100);
          const d = await getJson(`https://openapi.etsy.com/v3/application/listings/batch?listing_ids=${ids.join(",")}&includes=Images`);
          const img = {};
          for (const l of d.results || []) {
            const first = [...(l.images || [])].sort((a, b) => (a.rank || 0) - (b.rank || 0))[0];
            if (first) img[String(l.listing_id)] = first.url_170x135 || first.url_75x75 || first.url_570xN || "";
          }
          receipts.forEach(r => (r.lines || []).forEach(l => { if (img[l.listing_id]) l.img = img[l.listing_id]; }));
        } catch {}
      }

      const ads = [];
      const seenEntries = new Set();
      for (const e of ledgerResult.rows || []) {
        const type = String(e.ledger_type || "").toLowerCase();
        const kind = type.startsWith("prolist") ? "etsy" : type.startsWith("offsite_ads") ? "offsite" : "";
        if (!kind || seenEntries.has(e.entry_id)) continue;
        seenEntries.add(e.entry_id);
        ads.push({ ts: +e.created_timestamp || +e.create_date || 0, kind, amt: Number((-(+e.amount || 0) / 100).toFixed(2)) });
      }

      const body = {
        ok: true,
        currency: receipts.find(r => r.cur)?.cur || "",
        from, adsFrom, at: nowS,
        receipts,
        ads,
        ...(ledgerResult.error ? { adsError: ledgerResult.error } : {}),
      };
      if (!ledgerResult.error) await sharedPut("pulse", { body });
      return res.json(body);
    }

    // ── listing_pulse: the shop's listings in numbers, for the home page ───────
    // ?from=<unix s>  listings published since then, dated by their listing fee
    // (`published`; see below). `added` is the older count by
    // original_creation_timestamp — when the draft was made — kept as the
    // fallback if the ledger can't be read. A renewal moves created_timestamp,
    // so counting by that would call every renewal a new listing.
    // Never the whole catalog: a listing can't have been first created after its
    // latest renewal, so newest-first pages stop once created_timestamp passes
    // `from`; listings run four months from their last renewal, so oldest-first
    // active pages are the soonest to end and stop past 30 days out.
    if (action === "listing_pulse") {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const nowS = Math.floor(Date.now() / 1000);
      const from = Math.max(nowS - 400 * 86400, parseInt(req.query.from, 10) || nowS - 62 * 86400);
      const soon = nowS + 30 * 86400, lately = nowS - 30 * 86400;
      // Shared for 30 minutes (2 when someone presses refresh), if it reaches back far enough.
      const keptL = await sharedGet("listing_pulse");
      if (keptL?.body && keptL.body.from <= from && Date.now() - keptL.at < (req.query.fresh ? 2 : 30) * 60000)
        return res.json({ ...keptL.body, shared_at: Math.floor(keptL.at / 1000) });
      const { getJson, allPages, pagesWhile } = etsyQueue(authHeaders);
      const url = (state, offset, order = "desc", limit = 100) =>
        `https://openapi.etsy.com/v3/application/shops/${sid}/listings?${new URLSearchParams({ state, limit: String(limit), offset: String(offset), sort_on: "created", sort_order: order })}`;
      const sinceFrom = state => pagesWhile(o => url(state, o), last => +last.created_timestamp >= from);
      const q = { getJson, allPages };
      const [active, soldOut, inactive, ending, expired, draft, pub] = await Promise.all([
        sinceFrom("active"), sinceFrom("sold_out"), sinceFrom("inactive"),
        pagesWhile(o => url("active", o, "asc"), last => +last.ending_timestamp <= soon),
        pagesWhile(o => url("expired", o), last => +last.ending_timestamp >= lately),
        getJson(url("draft", 0, "desc", 1)),
        readPublished(q, sid, from, nowS + 60),
      ]);

      // The last week's new pieces with a picture and a title, for the side list.
      let recent = [];
      const recentPub = pub.published.filter(p => p.ts >= nowS - 8 * 86400).slice(-100);
      if (recentPub.length) {
        try {
          const byId = new Map((await briefListings(q, recentPub.map(p => p.id))).map(b => [b.id, b]));
          recent = recentPub.map(p => ({ ...(byId.get(p.id) || { id: p.id, title: "", state: "", img: "", price: 0, cur: "" }), ts: p.ts }));
        } catch {}
      }

      const seen = new Set();
      const added = [];
      for (const l of [...active.rows, ...soldOut.rows, ...inactive.rows]) {
        if (seen.has(l.listing_id) || !(+l.original_creation_timestamp >= from)) continue;
        seen.add(l.listing_id);
        added.push({ ts: +l.original_creation_timestamp, state: l.state });
      }
      const expiring = ending.rows.filter(l => +l.ending_timestamp <= soon).map(l => ({
        id: String(l.listing_id), title: String(l.title || "").slice(0, 90), ends: +l.ending_timestamp, auto: !!l.should_auto_renew, qty: +l.quantity || 0,
      }));
      const expiredLately = expired.rows.filter(l => +l.ending_timestamp >= lately).map(l => ({ ends: +l.ending_timestamp }));

      const bodyL = {
        ok: true, from, at: nowS,
        counts: { active: active.count, sold_out: soldOut.count, inactive: inactive.count, expired: expired.count, draft: +draft.count || 0 },
        added, expiring, expiredLately,
        ...pub, recent,
      };
      await sharedPut("listing_pulse", { body: bodyL });
      return res.json(bodyL);
    }

    // ── published: new listings between ?from and ?to (unix s), by listing fee ──
    // The home page's month switcher reads a past month (and the one before it,
    // for comparison) with this; see readPublished.
    if (action === "published") {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const nowS = Math.floor(Date.now() / 1000);
      const from = Math.max(nowS - 430 * 86400, parseInt(req.query.from, 10) || nowS - 62 * 86400);
      const to = Math.min(nowS + 60, parseInt(req.query.to, 10) || nowS + 60);
      if (!(to > from)) return res.status(400).json({ error: "to must be after from" });
      const { getJson, allPages } = etsyQueue(authHeaders);
      return res.json({ ok: true, from, to, at: nowS, ...(await readPublished({ getJson, allPages }, sid, from, to)) });
    }

    // ── listing_brief: picture, title, price and state for ?ids=1,2,3 (≤100) ──
    // For the home page's "Published" list on a day older than the week the
    // pulse sends details for.
    if (action === "listing_brief") {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      const ids = String(req.query.ids || "").split(",").map(v => v.trim()).filter(v => /^\d+$/.test(v)).slice(0, 100);
      if (!ids.length) return res.status(400).json({ error: "ids required" });
      const { getJson } = etsyQueue(pubHeaders);
      return res.json({ ok: true, items: await briefListings({ getJson }, ids) });
    }

    // ── ads_history: the shop's whole life, a row a day ─────────────────────────
    // Etsy Ads charges (prolist, and advector before it), Offsite Ads fees, sales
    // and orders, and how many listings went up or were renewed that day, from
    // ?from (unix s; default the shop's first day) to now. Days are India time.
    // The Insights tab keeps the rows and asks only for the last few days again.
    // Money is in $; rupee rows are turned at that year's average rate.
    if (action === "ads_history") {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const nowS = Math.floor(Date.now() / 1000);
      const { allPages, getJson } = etsyQueue(authHeaders);
      let from = parseInt(req.query.from, 10) || 0;
      if (!from) { const shop = await getJson(`https://openapi.etsy.com/v3/application/shops/${sid}`); from = +shop.create_date || +shop.created_timestamp || nowS - 365 * 86400; }
      const INR = { 2019: 71, 2020: 74, 2021: 74, 2022: 79, 2023: 82, 2024: 83.5, 2025: 86, 2026: 92 };
      const toUSD = (v, cur, ts) => cur === "INR" ? v / (INR[new Date(ts * 1000).getUTCFullYear()] || 92) : v;
      const dayOf = ts => new Date((ts + 19800) * 1000).toISOString().slice(0, 10);
      const windows = [];
      for (let a = from; a < nowS; a += 31 * 86400) windows.push([a, Math.min(nowS + 60, a + 31 * 86400 - 1)]);
      const [ledger, receipts] = await Promise.all([
        Promise.all(windows.map(([a, b]) => allPages(o => `https://openapi.etsy.com/v3/application/shops/${sid}/payment-account/ledger-entries?min_created=${a}&max_created=${b}&limit=100&offset=${o}`))).then(c => c.flat()),
        allPages(o => `https://openapi.etsy.com/v3/application/shops/${sid}/receipts?${new URLSearchParams({ was_paid: "true", limit: "100", offset: String(o), min_created: String(from), sort_on: "created", sort_order: "desc" })}`),
      ]);
      const days = {};
      const row = k => (days[k] ||= { k, etsy: 0, offsite: 0, sales: 0, orders: 0, fresh: 0 });
      const seen = new Set();
      for (const e of ledger) {
        if (seen.has(e.entry_id)) continue;
        seen.add(e.entry_id);
        const ts = +e.created_timestamp || +e.create_date || 0, type = String(e.ledger_type || "").toLowerCase();
        const amt = -toUSD((+e.amount || 0) / 100, e.currency, ts);
        if (type === "prolist" || type === "advector") row(dayOf(ts)).etsy += amt;
        else if (type.startsWith("offsite_ads_fee")) row(dayOf(ts)).offsite += amt;
        else if (["listing", "renew", "renew_expired", "auto_renew_expired"].includes(type)) row(dayOf(ts)).fresh += 1;
      }
      // And each order's lines, for what sells: the listing, its price in $, who bought.
      const lines = [];
      for (const r of receipts) {
        const ts = +r.created_timestamp || 0, m = r.subtotal?.amount != null ? r.subtotal : r.grandtotal;
        const d = row(dayOf(ts));
        d.sales += toUSD((+m?.amount || 0) / (+m?.divisor || 100), m?.currency_code, ts);
        d.orders += 1;
        // Line prices are list prices; the order's subtotal is after any sale or coupon, so lines are scaled to it.
        const listed = (r.transactions || []).reduce((a, t) => a + (+t.price?.amount || 0) / (+t.price?.divisor || 100) * (+t.quantity || 1), 0);
        const paid = (+m?.amount || 0) / (+m?.divisor || 100), f = listed > 0 && paid > 0 ? Math.min(1, paid / listed) : 1;
        for (const t of r.transactions || []) lines.push({
          k: dayOf(ts), rid: String(r.receipt_id), lid: String(t.listing_id || ""), qty: +t.quantity || 1,
          price: +(f * toUSD((+t.price?.amount || 0) / (+t.price?.divisor || 100), t.price?.currency_code || m?.currency_code, ts)).toFixed(2),
          title: String(t.title || "").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&").slice(0, 110),
          buyer: String(r.buyer_user_id || ""), name: String(r.name || "").slice(0, 40), country: r.country_iso || "",
        });
      }
      const out = Object.values(days).sort((a, b) => a.k.localeCompare(b.k))
        .map(d => ({ ...d, etsy: +d.etsy.toFixed(2), offsite: +d.offsite.toFixed(2), sales: +d.sales.toFixed(2) }));
      lines.sort((a, b) => a.k.localeCompare(b.k));
      // The server keeps the copy too (a browser save of ~650 KB could be lost), merged
      // into what's stored: a partial read only replaces the days it covers.
      let saved = false;
      try {
        const SB = process.env.VITE_SUPABASE_URL, KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (SB && KEY) {
          const hdr = { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
          const full = !parseInt(req.query.from, 10), cut = dayOf(from);
          const kept = full ? null : (await (await fetch(`${SB}/rest/v1/app_data?key=eq.ng-ads-history-v1&select=value`, { headers: hdr })).json())?.[0]?.value;
          if (full || kept?.days?.length) {
            const value = {
              at: Date.now(), firstDay: kept?.firstDay || dayOf(from),
              days: [...(kept?.days || []).filter(x => x.k < cut), ...out],
              lines: [...(kept?.lines || []).filter(x => x.k < cut), ...lines],
            };
            const w = await fetch(`${SB}/rest/v1/app_data?on_conflict=key`, { method: "POST", headers: { ...hdr, Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ key: "ng-ads-history-v1", value }) });
            saved = w.ok;
          }
        }
      } catch { /* the browser still saves its own copy */ }
      return res.json({ ok: true, from, through: nowS, firstDay: dayOf(from), days: out, lines, saved });
    }

    // ── insights: what the Insights tab works from, in one call ──────────────────
    // Every active listing with its lifetime views and favourites and what it
    // shows (photo and video counts); paid receipts for ?days (default 180) with
    // each line's listing, so sales can be put against listings; and the
    // ledger's ad charges for the last 90 days — Etsy Ads (prolist, a charge a
    // day) and Offsite Ads (a fee per attributed order, with its receipt).
    if (action === "insights") {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const nowS = Math.floor(Date.now() / 1000);
      const days = Math.min(400, Math.max(30, parseInt(req.query.days, 10) || 180));
      const audit = req.query.audit === "1";
      const from = nowS - days * 86400, adsFrom = nowS - 90 * 86400;
      const money = m => m && m.amount != null ? (+m.amount || 0) / (+m.divisor || 100) : 0;
      const { allPages, getJson } = etsyQueue(authHeaders);
      const listingsP = allPages(offset => `https://openapi.etsy.com/v3/application/shops/${sid}/listings?${new URLSearchParams({ state: "active", limit: "100", offset: String(offset), includes: "Images,Videos" })}`);
      const receiptsP = allPages(offset => `https://openapi.etsy.com/v3/application/shops/${sid}/receipts?${new URLSearchParams({ was_paid: "true", limit: "100", offset: String(offset), min_created: String(from), sort_on: "created", sort_order: "desc" })}`);
      const windows = [];
      for (let a = adsFrom; a < nowS; a += 30 * 86400) windows.push([a, Math.min(nowS + 60, a + 30 * 86400)]);
      const ledgerP = Promise.all(windows.map(([a, b]) => allPages(offset =>
        `https://openapi.etsy.com/v3/application/shops/${sid}/payment-account/ledger-entries?min_created=${a}&max_created=${b}&limit=100&offset=${offset}`
      ))).then(c => ({ rows: c.flat() }), e => ({ error: e.message }));
      // The shop itself: on vacation (Etsy puts a shop on hold this way), rating, sales.
      const shopP = getJson(`https://openapi.etsy.com/v3/application/shops/${sid}`).then(sh => ({
        name: sh.shop_name || "", vacation: !!sh.is_vacation, vacation_message: String(sh.vacation_message || "").slice(0, 300),
        rating: +sh.review_average || 0, reviews: +sh.review_count || 0, sold: +sh.transaction_sold_count || 0,
        active: +sh.listing_active_count || 0, updated: +sh.update_date || 0,
      }), e => ({ error: e.message }));
      const [rawListings, rawReceipts, ledger, shopInfo] = await Promise.all([listingsP, receiptsP, ledgerP, shopP]);

      const shape = l => {
        const img = [...(l.images || [])].sort((a, b) => (a.rank || 0) - (b.rank || 0))[0];
        return {
          id: String(l.listing_id), title: String(l.title || "").slice(0, 140),
          views: +l.views || 0, favs: +l.num_favorers || 0,
          price: money(l.price), cur: l.price?.currency_code || "", qty: +l.quantity || 0,
          photos: (l.images || []).length, video: (l.videos || []).length > 0,
          tags: (l.tags || []).length, sku: (l.skus || [])[0] || "",
          first: +l.original_creation_timestamp || +l.creation_timestamp || 0,
          ends: +l.ending_timestamp || 0, auto: !!l.should_auto_renew,
          img: img ? img.url_170x135 || img.url_570xN || "" : "", state: l.state || "active",
          // ?audit=1 (Raj's listing audit): what a listing is filed under and says.
          ...(audit ? {
            tagList: l.tags || [], materials: l.materials || [], taxonomy: +l.taxonomy_id || 0, section: l.shop_section_id ? +l.shop_section_id : 0,
            descLen: String(l.description || "").length, descHead: String(l.description || "").slice(0, 400),
            whoMade: l.who_made || "", whenMade: l.when_made || "", shipProfile: l.shipping_profile_id ? String(l.shipping_profile_id) : "",
            returnPolicy: l.return_policy_id ? String(l.return_policy_id) : "", procMax: +l.processing_max || 0,
            weight: +l.item_weight || 0, variations: !!l.has_variations, personal: !!l.is_personalizable, url: l.url || "",
            updated: +l.updated_timestamp || +l.last_modified_timestamp || 0,
          } : {}),
        };
      };
      const listings = rawListings.map(shape);
      const VOID = ["canceled", "cancelled", "fully refunded", "fully_refunded"];
      const seen = new Set(), receipts = [];
      for (const r of rawReceipts) {
        const id = String(r.receipt_id);
        if (seen.has(id)) continue;
        seen.add(id);
        const status = String(r.status || "").toLowerCase();
        if (VOID.includes(status)) continue;
        const refunded = (r.refunds || []).reduce((t, rf) => t + money(rf.amount), 0);
        receipts.push({
          id, ts: +r.create_timestamp || +r.created_timestamp || 0,
          sales: Math.max(0, Number((money(r.grandtotal) - money(r.total_tax_cost) - money(r.total_vat_cost) - refunded).toFixed(2))),
          country: r.country_iso || "",
          buyer: String(r.buyer_user_id || ""),
          lines: (r.transactions || []).map(t => ({ lid: String(t.listing_id || ""), qty: +t.quantity || 1, amt: Number((money(t.price) * (+t.quantity || 1)).toFixed(2)), title: String(t.title || "").slice(0, 90) })),
        });
      }
      /* The listings behind those orders that aren't on sale any more — a one
         of a kind piece leaves the active list the moment it sells — read in
         batches, so their sales still count against their views. */
      const activeIds = new Set(listings.map(l => l.id));
      const goneIds = [...new Set(receipts.flatMap(r => r.lines.map(l => l.lid)).filter(id => id && !activeIds.has(id)))];
      const others = [];
      for (let i = 0; i < goneIds.length && i < 1500; i += 100) {
        try {
          const d = await getJson(`https://openapi.etsy.com/v3/application/listings/batch?listing_ids=${goneIds.slice(i, i + 100).join(",")}&includes=Images,Videos`);
          for (const l of d.results || []) others.push(shape(l));
        } catch { /* a batch that fails leaves those rows without views */ }
      }
      const ads = [], seenE = new Set();
      for (const e of ledger.rows || []) {
        const type = String(e.ledger_type || "").toLowerCase();
        const kind = type.startsWith("prolist") ? "etsy" : type.startsWith("offsite_ads") ? "offsite" : "";
        if (!kind || seenE.has(e.entry_id)) continue;
        seenE.add(e.entry_id);
        ads.push({ ts: +e.created_timestamp || +e.create_date || 0, kind, amt: Number((-(+e.amount || 0) / 100).toFixed(2)), ref: String(e.reference_id || ""), rtype: String(e.reference_type || "") });
      }
      return res.json({ ok: true, at: nowS, days, shop: shopInfo, currency: receipts.find(() => true) ? (rawReceipts[0]?.grandtotal?.currency_code || "") : "", listings, others, receipts, ads, ...(ledger.error ? { adsError: ledger.error } : {}) });
    }

    // ── renewal_queue: listings that have come off the shop, and the ones about to ─
    // For Listing Manager's Renew tab. Expired listings most recently ended first
    // (a listing ends four months after its last renewal, so newest-created is
    // newest-ended), back to ?back=<days> (default 365); active listings ending
    // within ?days=<n> (default 30), soonest first. Each row carries what the
    // renew-or-skip call needs from the listing itself — age, views, favourites —
    // and no description, so a long queue stays a small reply. Sales are a call
    // of their own (renewal_stats): one Etsy request per listing, so they are
    // only asked for the rows on screen.
    if (action === "renewal_queue") {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const nowS = Math.floor(Date.now() / 1000);
      const days = Math.min(60, Math.max(1, parseInt(req.query.days, 10) || 30));
      const back = Math.min(1500, Math.max(1, parseInt(req.query.back, 10) || 365));
      const soon = nowS + days * 86400, since = nowS - back * 86400;
      const { getJson, pagesWhile } = etsyQueue(authHeaders);
      const url = (state, offset, order) =>
        `https://openapi.etsy.com/v3/application/shops/${sid}/listings?${new URLSearchParams({ state, limit: "100", offset: String(offset), sort_on: "created", sort_order: order, includes: "Images" })}`;
      // Expired pages are read together once the first says how many there are —
      // one after another took twenty seconds. Twelve pages at most: a queue
      // longer than 1,200 is worked through over weeks, newest first.
      const expiredRows = async () => {
        const first = await getJson(url("expired", 0, "desc"));
        const rows = [...(first.results || [])];
        const count = +first.count || rows.length;
        if (rows.length === 100 && +rows[99].ending_timestamp >= since) {
          const offsets = [];
          for (let o = 100; o < Math.min(count, 1200); o += 100) offsets.push(o);
          (await Promise.all(offsets.map(o => getJson(url("expired", o, "desc"))))).forEach(p => rows.push(...(p.results || [])));
        }
        return { rows, count };
      };
      const [ending, expired] = await Promise.all([
        pagesWhile(o => url("active", o, "asc"), last => +last.ending_timestamp <= soon),
        expiredRows(),
      ]);
      const row = l => {
        const img = [...(l.images || [])].sort((a, b) => (a.rank || 0) - (b.rank || 0))[0];
        return {
          id: String(l.listing_id),
          title: String(l.title || "").slice(0, 140),
          state: l.state,
          ends: +l.ending_timestamp || 0,
          first: +l.original_creation_timestamp || +l.creation_timestamp || 0,
          renewed: +l.created_timestamp || 0,
          views: l.views != null ? +l.views : null,
          favs: +l.num_favorers || 0,
          qty: +l.quantity || 0,
          price: l.price?.amount != null ? (+l.price.amount || 0) / (+l.price.divisor || 100) : 0,
          cur: l.price?.currency_code || "",
          auto: !!l.should_auto_renew,
          sku: (l.skus || [])[0] || "",
          variations: !!l.has_variations,
          img: img ? img.url_170x135 || img.url_570xN || img.url_75x75 || "" : "",
          url: l.url || `https://www.etsy.com/listing/${l.listing_id}`,
        };
      };
      return res.json({
        ok: true, at: nowS, days, back,
        counts: { expired: expired.count, ending: ending.rows.filter(l => +l.ending_timestamp <= soon).length },
        expired: expired.rows.filter(l => +l.ending_timestamp >= since).map(row),
        ending: ending.rows.filter(l => +l.ending_timestamp <= soon).map(row),
      });
    }

    // ── renewal_stats: what each listing has sold, for the renew-or-skip call ──
    // ?ids=1,2,3 (up to 25). Etsy's transactions for one listing — every unit
    // sold through it, whichever receipt it was on. Lifetime, the last four
    // months (one listing term, what a renewal buys) and the last year.
    if (action === "renewal_stats") {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const ids = [...new Set(String(req.query.ids || "").split(",").map(s => s.trim()).filter(s => /^\d+$/.test(s)))].slice(0, 25);
      if (!ids.length) return res.status(400).json({ error: "ids required" });
      const nowS = Math.floor(Date.now() / 1000);
      const money = m => m && m.amount != null ? (+m.amount || 0) / (+m.divisor || 100) : 0;
      const { getJson } = etsyQueue(authHeaders);
      const page = (id, offset) => getJson(`https://openapi.etsy.com/v3/application/shops/${sid}/listings/${id}/transactions?limit=100&offset=${offset}`);
      const stats = {};
      /* Another screen read these lately: an expired listing's sales don't
         change (?exp= lists those, kept a week), an active one's are kept
         12 hours. Only the rest are asked of Etsy. */
      const expIds = new Set(String(req.query.exp || "").split(",").map(x => x.trim()));
      const have = await sharedStats(ids);
      const ask = [];
      for (const id of ids) {
        const h = have.get(id);
        if (h?.s && Date.now() - (h.at || 0) < (expIds.has(id) ? 7 * 86400000 : 12 * 3600000)) stats[id] = h.s; else ask.push(id);
      }
      await Promise.all(ask.map(async id => {
        try {
          const first = await page(id, 0);
          const txns = [...(first.results || [])];
          const count = +first.count || txns.length;
          // A repeatable piece can pass a hundred sales; read on (to a thousand)
          // rather than guess which end of the list Etsy put the recent ones.
          for (let o = 100; o < Math.min(count, 1000); o += 100) txns.push(...((await page(id, o)).results || []));
          const s = { orders: count, units: 0, revenue: 0, last: 0, u120: 0, u365: 0, cur: "" };
          const seen = new Set();
          for (const t of txns) {
            if (seen.has(t.transaction_id)) continue;
            seen.add(t.transaction_id);
            const ts = +t.created_timestamp || +t.create_timestamp || +t.paid_timestamp || 0;
            const q = +t.quantity || 1;
            s.units += q;
            s.revenue += money(t.price) * q;
            s.cur = s.cur || t.price?.currency_code || "";
            if (ts > s.last) s.last = ts;
            if (ts >= nowS - 120 * 86400) s.u120 += q;
            if (ts >= nowS - 365 * 86400) s.u365 += q;
          }
          s.revenue = Number(s.revenue.toFixed(2));
          if (count > txns.length) s.partial = true;
          stats[id] = s;
        } catch (e) { stats[id] = { error: e.message }; }
      }));
      await keepStats(ask.filter(id => stats[id] && !stats[id].error).map(id => ({ id, at: Date.now(), s: stats[id] })));
      return res.json({ ok: true, at: nowS, stats, asked: ask.length });
    }

    // ── renewal_ledger: what Etsy charged, per listing and per sale ──────────────
    // ?k=<n>[,<n>,<n>] — 30-day windows counted from RENEW_EPOCH, so a past window
    // never changes and the browser keeps it. Each window is that stretch of the
    // payment-account ledger (it answers 31 days at most), the orders placed in it
    // and the payments behind its processing fees — a few requests, whatever the
    // number of listings. The browser files the costs under each listing: its own
    // listing and renewal fees by listing id, the fees on its sales by
    // transaction and by order. See ledgerWindow.
    if (action === "renewal_ledger") {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const nowS = Math.floor(Date.now() / 1000);
      const ks = [...new Set(String(req.query.k || "").split(",").map(x => parseInt(x, 10)).filter(n => Number.isFinite(n) && n >= 0))].slice(0, 3);
      if (!ks.length) return res.status(400).json({ error: "k required" });
      const q = etsyQueue(authHeaders);
      const windows = await Promise.all(ks.map(k => ledgerWindow(q, sid, k, nowS).catch(e => ({ k, error: e.message }))));
      return res.json({ ok: true, at: nowS, epoch: RENEW_EPOCH, windows });
    }

    // ── renewal_listing: one listing whole, photos included, to pre-fill the form ─
    // The batch endpoint answers for a listing in any state — the single-listing
    // one only for what's on sale — so an expired listing reads back too.
    if (action === "renewal_listing") {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const id = String(req.query.listing_id || "").replace(/\D/g, "");
      if (!id) return res.status(400).json({ error: "listing_id required" });
      // A listing deleted on Etsy (by hand, or by Etsy) leaves the expired list
      // for good, but a queue read before then still shows it: say so by name,
      // so the queue can drop it and offer to list the piece as new.
      const { getJson } = etsyQueue(authHeaders);
      // Videos too, for the renew review (the form ignores them).
      const { results } = await batchListings(getJson, [id], "Images,Videos");
      const listing = results[0];
      if (!listing) return res.status(404).json({ ok: false, gone: true, listing_id: id, error: "Etsy no longer has this listing — it was deleted on Etsy, so it can't be renewed" });
      // Its own reviews, for the renew review: how many and the average stars.
      let reviews = null;
      if (req.query.reviews) {
        try {
          const rv = await getJson(`https://openapi.etsy.com/v3/application/listings/${id}/reviews?limit=100`);
          const stars = (rv.results || []).map(r => +r.rating || 0).filter(Boolean);
          reviews = { count: +rv.count || stars.length, avg: stars.length ? stars.reduce((a, b) => a + b, 0) / stars.length : 0 };
        } catch { /* left out; the photos still come back */ }
      }
      return res.json({ ok: true, listing, reviews });
    }

    // ── link_check: is listing ?listing_id this shop's own? ───────────────────
    // "Link existing" pastes any Etsy link. The listing is read with this
    // shop's own login, so a draft (state "draft", which only its owner can
    // see) reads back as well as a live one, and its shop_id says whether it
    // is this shop's — an Atyahara listing linked as EarthEditions would have
    // every later save write to the wrong shop.
    if (action === "link_check") {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      if (!token) return res.status(401).json({ error: `Not signed in to Etsy (${etsyShop().name})`, fix: "Visit /api/etsy-auth?action=start" });
      const id = String(req.query.listing_id || "").replace(/\D/g, "");
      if (!id) return res.status(400).json({ error: "listing_id required" });
      const r = await fetch(`https://openapi.etsy.com/v3/application/listings/${id}`, { headers: authHeaders });
      const d = await r.json().catch(() => ({}));
      // A draft of another shop is hidden from this one: Etsy answers 403 or 404.
      if (r.status === 404 || r.status === 403) return res.json({ ok: false, found: false, listing_id: id, error: `${etsyShop().name} has no listing ${id} on Etsy (another shop's draft, or deleted)` });
      if (!r.ok) return res.status(r.status).json({ ok: false, error: etsyMessage(d) });
      const mine = String(d.shop_id || "") === String(sid);
      return res.json({ ok: mine, found: true, mine, listing_id: id, shop_id: d.shop_id, shop: etsyShop().name,
        state: d.state || "", title: String(d.title || "").slice(0, 140), url: d.url || `https://www.etsy.com/listing/${id}`,
        ...(mine ? {} : { error: `Listing ${id} belongs to another Etsy shop, not ${etsyShop().name}` }) });
    }

    // ── receipt: single receipt by ID (requires OAuth) ─────────────────────────
    if (action === "receipt") {
      if (!receipt_id) return res.status(400).json({ error: "receipt_id required" });
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/receipts/${receipt_id}`, { headers: authHeaders });
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json({ error: data.error || "Etsy API error", details: data });
      return res.json(data);
    }

    // ── payments: gross/fees/net per receipt (requires OAuth) ──────────────────
    // ?receipt_ids=1,2,3 (max 40 per call). Returns { payments: { [receiptId]: {gross,fees,net,currency} } }.
    // Etsy's payment objects are the source of truth for what the seller actually earns —
    // receipt totals don't include processing/transaction fees.
    if (action === "payments") {
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const ids = String(req.query.receipt_ids || "").split(",").map(s => s.trim()).filter(Boolean).slice(0, 40);
      if (!ids.length) return res.status(400).json({ error: "receipt_ids required" });
      const money = m => m && m.amount != null ? (+m.amount || 0) / (+m.divisor || 100) : null;
      const paymentAmounts = payment => {
        const read = prefix => ["gross", "fees", "net"].map(key => money(payment[`${prefix}_${key}`]));
        const amount = read("amount");
        const posted = read("posted");
        const adjusted = read("adjusted");
        // Etsy presents settled earnings from its posted fields. Adjusted fields take
        // precedence when an order has a later refund or payment adjustment.
        const hasValues = values => values.some(value => value != null);
        const hasAdjustment = adjusted.some(value => Math.abs(value || 0) > 0);
        if (hasAdjustment) return { values: adjusted, source: "adjusted" };
        if (hasValues(posted)) return { values: posted, source: "posted" };
        return { values: amount.map(value => value || 0), source: "amount" };
      };
      const payments = {};
      const fetchOne = async rid => {
        try {
          const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/receipts/${rid}/payments`, { headers: authHeaders });
          if (!r.ok) return;
          const d = await r.json();
          const list = d.results || [];
          if (!list.length) return;
          // A receipt can (rarely) have multiple payment records — sum them.
          const totals = list.reduce((sum, payment) => {
            const { values, source } = paymentAmounts(payment);
            sum.gross += values[0] || 0;
            sum.fees += values[1] || 0;
            sum.net += values[2] || 0;
            if (source === "adjusted" || (source === "posted" && sum.source === "amount")) sum.source = source;
            return sum;
          }, { gross: 0, fees: 0, net: 0, source: "amount" });
          payments[String(rid)] = {
            gross: Number(totals.gross.toFixed(2)),
            fees: Number(totals.fees.toFixed(2)),
            net: Number(totals.net.toFixed(2)),
            source: totals.source,
            currency: list[0]?.shop_currency || list[0]?.currency || "",
          };
        } catch {}
      };
      for (let i = 0; i < ids.length; i += 8) {
        await Promise.all(ids.slice(i, i + 8).map(fetchOne));
      }
      return res.json({ ok: true, payments });
    }

    // ── earnings: EXACT per-receipt "you earned" from the payment-account ledger ─
    // A receipt's payment record only carries the processing fee; the transaction
    // fee, regulatory operating fee, etc. are separate ledger entries. We sum every
    // ledger entry tied to a receipt (via its receipt_id, payment ids, or transaction
    // ids) — that signed sum is exactly what Etsy shows as "You earned". Falls back to
    // the payment net when no ledger entries can be attributed (e.g. missing scope).
    // ?receipt_ids=1,2,3 (max 40). Add &debug=1 to see the matched ledger lines.
    if (action === "earnings") {
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const ids = String(req.query.receipt_ids || "").split(",").map(s => s.trim()).filter(Boolean).slice(0, 40);
      if (!ids.length) return res.status(400).json({ error: "receipt_ids required" });
      const debug = req.query.debug === "1";
      const money = m => m && m.amount != null ? (+m.amount || 0) / (+m.divisor || 100) : 0;

      // 1. Per receipt: grandtotal (buyer paid), transaction ids, created ts, and the
      //    payment record (net for fallback, payment ids, currency).
      const info = {}; // rid -> { buyerPaid, currency, created, ids:Set(candidate ids), net }
      const fetchOne = async rid => {
        const key = String(rid);
        const rec = { buyerPaid: 0, currency: "", created: 0, ids: new Set([key]), net: 0 };
        try {
          const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/receipts/${rid}`, { headers: authHeaders });
          if (r.ok) {
            const d = await r.json();
            rec.buyerPaid = money(d.grandtotal);
            rec.currency = d.grandtotal?.currency_code || rec.currency;
            rec.created = +d.create_timestamp || +d.created_timestamp || +d.creation_tsz || 0;
            for (const t of d.transactions || []) if (t.transaction_id != null) rec.ids.add(String(t.transaction_id));
            // Cancellation: Etsy marks status "canceled", or the buyer was fully
            // refunded. This detail fetch is authoritative — the order-list receipt
            // often lacks refunds, so a cancellation after the initial sync is only
            // reliably seen here.
            const st = String(d.status || "").toLowerCase();
            const refunded = (d.refunds || []).reduce((s, rf) => s + money(rf.amount || rf.gross || rf), 0);
            rec.status = st;
            rec.canceled = ["canceled", "cancelled"].includes(st) || (rec.buyerPaid > 0 && refunded >= rec.buyerPaid - 0.01);
            rec.refunded = Number(refunded.toFixed(2));
          }
        } catch {}
        // Etsy fills the net into different fields per shop (adjusted → posted → amount);
        // reading only amount_net returned 0 for shops that use posted_net.
        const netOf = p => {
          for (const m of [p.adjusted_net, p.posted_net, p.amount_net]) if (m && m.amount != null && +m.amount !== 0) return money(m);
          return money(p.posted_net || p.amount_net);
        };
        try {
          const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/receipts/${rid}/payments`, { headers: authHeaders });
          if (r.ok) {
            const d = await r.json();
            for (const p of d.results || []) {
              rec.net += netOf(p);
              if (!rec.currency) rec.currency = p.shop_currency || p.currency || "";
              if (p.payment_id != null) rec.ids.add(String(p.payment_id));
              if (!rec.created) rec.created = +p.create_timestamp || 0;
            }
          }
        } catch {}
        info[key] = rec;
      };
      for (let i = 0; i < ids.length; i += 8) await Promise.all(ids.slice(i, i + 8).map(fetchOne));

      // 2. Ledger window derived from the receipts' create dates (fees post within a
      //    day or two); default to a 60-day look-back if timestamps are missing.
      const nowS = Math.floor(Date.now() / 1000);
      const createds = Object.values(info).map(r => r.created).filter(Boolean);
      const minCreated = (createds.length ? Math.min(...createds) : nowS - 60 * 86400) - 3 * 86400;
      const maxCreated = nowS + 86400;

      // candidate id -> receipt id
      const idToReceipt = new Map();
      for (const [rid, rec] of Object.entries(info)) for (const cid of rec.ids) if (!idToReceipt.has(cid)) idToReceipt.set(cid, rid);

      // 3. Page the ledger; attribute each entry to a receipt by reference_id.
      const attributed = {}; // rid -> { sum, entries:[] }
      let offset = 0, pages = 0, ledgerErr = null;
      while (pages < 25) {
        let d;
        try {
          const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/payment-account/ledger-entries?min_created=${minCreated}&max_created=${maxCreated}&limit=100&offset=${offset}`, { headers: authHeaders });
          if (!r.ok) { ledgerErr = `ledger ${r.status}`; break; }
          d = await r.json();
        } catch (e) { ledgerErr = e.message; break; }
        const results = d.results || [];
        for (const e of results) {
          const rid = idToReceipt.get(String(e.reference_id != null ? e.reference_id : ""));
          if (!rid) continue;
          const amt = (+e.amount || 0) / 100;
          const a = attributed[rid] || (attributed[rid] = { sum: 0, entries: [] });
          a.sum += amt;
          if (debug) a.entries.push({ amount: +amt.toFixed(2), description: e.description, ref_type: e.reference_type, ref_id: String(e.reference_id) });
        }
        pages++;
        if (results.length < 100) break;
        offset += 100;
      }

      // 4. Prefer the exact ledger sum; fall back to the payment net.
      const payments = {};
      for (const rid of ids) {
        const rec = info[String(rid)];
        const att = attributed[String(rid)];
        const cancelInfo = rec ? { canceled: !!rec.canceled, status: rec.status || "", refunded: rec.refunded || 0 } : {};
        if (att && Math.abs(att.sum) > 0.001) {
          const earned = Number(att.sum.toFixed(2));
          const gross = Number((rec?.buyerPaid || earned).toFixed(2));
          payments[String(rid)] = { gross, net: earned, fees: Number((gross - earned).toFixed(2)), currency: rec?.currency || "", source: "ledger", matched: att.entries.length || undefined, ...cancelInfo, ...(debug ? { entries: att.entries } : {}) };
        } else if (rec) {
          const gross = Number((rec.buyerPaid || rec.net).toFixed(2)), net = Number(rec.net.toFixed(2));
          payments[String(rid)] = { gross, net, fees: Number((gross - net).toFixed(2)), currency: rec.currency || "", source: "payment", ...cancelInfo };
        }
      }
      return res.json({ ok: true, payments, window: { minCreated, maxCreated }, ...(ledgerErr ? { ledgerErr } : {}) });
    }

    // ── complete_order / add_tracking: mark receipt shipped with tracking ───
    if (action === "complete_order" || action === "add_tracking" || action === "submit_tracking") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      if (!token) return res.status(401).json({
        error: "OAuth token required to update Etsy orders.",
        fix: "Reconnect Etsy so the app can request transactions_w."
      });
      const body = req.body || {};
      const targetReceiptId = body.receipt_id || body.receiptId || receipt_id;
      if (!targetReceiptId) return res.status(400).json({ error: "receipt_id required" });
      const trackingCode = String(body.tracking_code || body.trackingCode || body.tracking || "").trim();
      const carrierName = String(body.carrier_name || body.carrierName || body.carrier || "other").trim() || "other";
      const basePayload = {};
      if (trackingCode) basePayload.tracking_code = trackingCode;
      if (body.note_to_buyer || body.noteToBuyer) basePayload.note_to_buyer = body.note_to_buyer || body.noteToBuyer;
      if (body.send_bcc !== undefined) basePayload.send_bcc = !!body.send_bcc;
      const postTracking = async carrier => {
        const payload = { ...basePayload, ...(carrier ? { carrier_name: carrier } : {}) };
        const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/receipts/${targetReceiptId}/tracking`, {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const { data } = await readJsonish(r);
        return { r, data };
      };
      let { r, data } = await postTracking(carrierName);
      let usedCarrier = carrierName;
      // Etsy only accepts carriers from its own list. For couriers it doesn't know
      // (Cirro, ShipGlobal, etc.) it 400s on carrier_name — retry as "other" so the
      // order still ships; the real courier + tracking link stay recorded in the app.
      if (!r.ok && carrierName && carrierName.toLowerCase() !== "other"
        && !/scope|permission|forbidden|transactions_w/i.test(JSON.stringify(data || {}))
        && (r.status === 400 || /carrier/i.test(JSON.stringify(data || {})))) {
        ({ r, data } = await postTracking("other"));
        usedCarrier = "other";
      }
      if (!r.ok) {
        const msg = etsyMessage(data);
        return res.status(r.status).json({
          error: msg,
          details: data,
          fix: /scope|permission|forbidden|transactions_w/i.test(String(msg))
            ? "Reconnect Etsy from the Etsy manager so the new transactions_w permission is granted."
            : undefined,
        });
      }
      return res.json({ ok: true, receipt: data, tracking_code: trackingCode, carrier_name: carrierName, carrier_sent: usedCarrier });
    }

    // ── discounts: active shop sales / discounts ─────────────────────────────
    if (action === "discounts") {
      if (!token) return res.status(401).json({ error: "OAuth token required" });
      const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/discounts`, { headers: authHeaders });
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json({ error: data.error || "Etsy API error", details: data });
      return res.json(data);
    }

    // ── sections: shop sections ───────────────────────────────────────────────
    if (action === "sections") {
      const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/sections`, { headers: authHeaders });
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json({ error: data.error || "Etsy API error", details: data });
      return res.json(data);
    }

    // ── create_section: a new shop section by name (returns it if it exists) ──
    if (action === "create_section") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const title = String(req.body?.title || "").trim().slice(0, 24);
      if (!title) return res.status(400).json({ error: "A section name is needed" });
      const norm = t => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const cur = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/sections`, { headers: authHeaders }).then(r => r.json()).catch(() => ({}));
      const have = (cur.results || []).find(x => norm(x.title) === norm(title));
      if (have) return res.json({ ...have, existed: true });
      const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/sections`, {
        method: "POST", headers: { ...authHeaders, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ title }).toString(),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json({ error: `Etsy didn't make the section: ${d.error || r.status}` });
      return res.json(d);
    }

    /* Delete a shop section — only an empty one, so no listing is left
       without its section by mistake. */
    if (action === "delete_section") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const secId = +req.body?.shop_section_id;
      if (!secId) return res.status(400).json({ error: "shop_section_id required" });
      const cur = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/sections/${secId}`, { headers: authHeaders }).then(r => r.json()).catch(() => ({}));
      if (+cur.active_listing_count > 0) return res.status(409).json({ error: `That section still has ${cur.active_listing_count} listings — move them first.` });
      const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/sections/${secId}`, { method: "DELETE", headers: authHeaders });
      if (!r.ok) { const d = await r.json().catch(() => ({})); return res.status(r.status).json({ error: `Etsy didn't delete the section: ${d.error || r.status}` }); }
      return res.json({ ok: true, deleted: secId });
    }

    // ── listings: active listings with images ─────────────────────────────────
    if (action === "listings") {
      const state = req.query.state || "active";
      const p = new URLSearchParams({ state, limit, offset });
      p.append("includes[]", "Images");
      const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/listings?${p}`, { headers: authHeaders });
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json({ error: data.error || "Etsy API error", details: data });
      return res.json(data);
    }

    // ── listings_all: paginate all active + draft + inactive + sold_out listings
    if (action === "listings_all") {
      const results = [];
      const stateErrors = [];
      const once = (url) => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 12000); // 12s per request
        return fetch(url, { headers: authHeaders, signal: ctrl.signal })
          .finally(() => clearTimeout(t));
      };
      // The tab loads orders, sections and discounts alongside this, and a push
      // or publish may be running too: a 429 waits and tries again instead of
      // leaving that state's listings out.
      const etsyFetch = async (url) => {
        for (let attempt = 0; ; attempt++) {
          const r = await once(url);
          if (r.status !== 429 || attempt >= 3) return r;
          await new Promise(s => setTimeout(s, 800 * (attempt + 1)));
        }
      };
      for (const state of ["active", "draft", "inactive", "sold_out"]) {
        if (state !== "active") await new Promise(r => setTimeout(r, 250));
        const p0 = new URLSearchParams({ state, limit: "100", offset: "0" });
        p0.append("includes[]", "Images");
        let r0;
        try {
          r0 = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${sid}/listings?${p0}`);
        } catch (e) {
          stateErrors.push({ state, status: 0, error: e.name === "AbortError" ? "timeout" : e.message });
          continue;
        }
        if (!r0.ok) {
          const e = await r0.json().catch(() => ({}));
          stateErrors.push({ state, status: r0.status, error: e.error || e.message || "unknown" });
          continue;
        }
        const d0 = await r0.json();
        results.push(...(d0.results || []));
        const total = d0.count || 0;
        if (total > 100) {
          const pageCount = Math.ceil((total - 100) / 100);
          // Sequential + throttled — parallel page fetches tripped Etsy's per-second
          // rate limit (10 req/s), which failed the whole load. ~4 req/s is safe.
          for (let i = 1; i <= pageCount; i++) {
            await new Promise(r => setTimeout(r, 250));
            const p = new URLSearchParams({ state, limit: "100", offset: String(i * 100) });
            p.append("includes[]", "Images");
            try {
              const r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${sid}/listings?${p}`);
              if (r.ok) { const d = await r.json(); results.push(...(d.results || [])); }
            } catch { /* skip a failed page, keep going */ }
          }
        }
      }
      return res.json({ count: results.length, results, stateErrors: stateErrors.length ? stateErrors : undefined });
    }

    // ── listing_images: images for a listing ──────────────────────────────────
    if (action === "listing_images") {
      const { listing_id } = req.query;
      if (!listing_id) return res.status(400).json({ error: "listing_id required" });
      const r = await fetch(`https://openapi.etsy.com/v3/application/listings/${listing_id}/images`, { headers: pubHeaders });
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json({ error: data.error || "Etsy API error", details: data });
      return res.json(data);
    }

    /* listing_videos: what Etsy holds for a listing. Public like the images
       endpoint — the listing is already public, so no OAuth is needed to read
       back what is on it. Etsy allows one video per listing today, but the
       endpoint answers with a list, so it is passed through as one. */
    if (action === "listing_videos") {
      const { listing_id } = req.query;
      if (!listing_id) return res.status(400).json({ error: "listing_id required" });
      const r = await fetch(`https://openapi.etsy.com/v3/application/listings/${listing_id}/videos`, { headers: pubHeaders });
      const data = await r.json();
      // A listing with no video answers 404 on some shops rather than an empty
      // list; that is an absence, not a failure, and the screen should say so.
      if (r.status === 404) return res.json({ count: 0, results: [] });
      if (!r.ok) return res.status(r.status).json({ error: data.error || "Etsy API error", details: data });
      return res.json(data);
    }

    // ── listing: single listing detail ────────────────────────────────────────
    if (action === "listing") {
      const { listing_id } = req.query;
      if (!listing_id) return res.status(400).json({ error: "listing_id required" });
      const r = await fetch(`https://openapi.etsy.com/v3/application/listings/${listing_id}`, { headers: pubHeaders });
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json({ error: data.error || "Etsy API error", details: data });
      return res.json(data);
    }

    // ── upload_listing_image: fetch image from URL and POST to Etsy listing ─────
    if (action === "upload_listing_image") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      if (!token) return res.status(401).json({ error: "OAuth token required" });
      const { listing_id } = req.query;
      const { image_url, rank = 1 } = req.body || {};
      if (!listing_id || !image_url) return res.status(400).json({ error: "listing_id and image_url required" });
      const imgR = await fetch(image_url);
      if (!imgR.ok) return res.status(400).json({ error: `Could not fetch image (${imgR.status})` });
      const imgBuf = await imgR.arrayBuffer();
      const ct = imgR.headers.get("content-type") || "image/jpeg";
      const ext = ct.includes("png") ? "png" : ct.includes("webp") ? "webp" : "jpg";
      const form = new FormData();
      form.append("image", new Blob([imgBuf], { type: ct }), `img.${ext}`);
      form.append("rank", String(rank));
      const r = await fetch(
        `https://openapi.etsy.com/v3/application/shops/${sid}/listings/${listing_id}/images`,
        { method: "POST", headers: { "x-api-key": key, Authorization: `Bearer ${token}` }, body: form }
      );
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json({ error: data.error || "Image upload failed", details: data });
      return res.json(data);
    }

    // ── upload_listing_video: fetch video from URL and POST to Etsy listing ─────
    // Etsy allows ONE video per listing: MP4, ≤100MB, ~5–15s.
    if (action === "upload_listing_video") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      if (!token) return res.status(401).json({ error: "OAuth token required" });
      const { listing_id } = req.query;
      const { video_url, name = "video" } = req.body || {};
      if (!listing_id || !video_url) return res.status(400).json({ error: "listing_id and video_url required" });
      const vR = await fetch(video_url);
      if (!vR.ok) return res.status(400).json({ error: `Could not fetch video (${vR.status})` });
      const vBuf = await vR.arrayBuffer();
      const ct = vR.headers.get("content-type") || "video/mp4";
      const form = new FormData();
      form.append("video", new Blob([vBuf], { type: ct }), "video.mp4");
      form.append("name", String(name).slice(0, 70));
      const r = await fetch(
        `https://openapi.etsy.com/v3/application/shops/${sid}/listings/${listing_id}/videos`,
        { method: "POST", headers: { "x-api-key": key, Authorization: `Bearer ${token}` }, body: form }
      );
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json({ error: data.error || "Video upload failed", details: data });
      return res.json(data);
    }

    // ── delete_listing_image: remove an image from a listing ──────────────────
    if (action === "delete_listing_image") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      if (!token) return res.status(401).json({ error: "OAuth token required" });
      const { listing_id, listing_image_id } = { ...req.query, ...(req.body || {}) };
      if (!listing_id || !listing_image_id) return res.status(400).json({ error: "listing_id and listing_image_id required" });
      const r = await fetch(
        `https://openapi.etsy.com/v3/application/shops/${sid}/listings/${listing_id}/images/${listing_image_id}`,
        { method: "DELETE", headers: authHeaders }
      );
      if (!r.ok) { const d = await r.json().catch(() => ({})); return res.status(r.status).json({ error: d.error || "Delete failed" }); }
      return res.json({ ok: true });
    }

    /* delete_listing_video: Etsy holds one video a listing, so a reshot one
       takes the old one off first (renew tasks). */
    if (action === "delete_listing_video") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      if (!token) return res.status(401).json({ error: "OAuth token required" });
      const { listing_id, video_id } = { ...req.query, ...(req.body || {}) };
      if (!listing_id || !video_id) return res.status(400).json({ error: "listing_id and video_id required" });
      const r = await fetch(
        `https://openapi.etsy.com/v3/application/shops/${sid}/listings/${listing_id}/videos/${video_id}`,
        { method: "DELETE", headers: authHeaders }
      );
      if (!r.ok) { const d = await r.json().catch(() => ({})); return res.status(r.status).json({ error: d.error || "Video delete failed" }); }
      return res.json({ ok: true });
    }

    /* set_dimensions: a piece's measured size, from a renew task. An exact
       piece's size goes in Etsy's dimension fields, and as a "Dimensions:"
       line at the end of the description when that gives no size. A
       repeatable (range: true) gets a from–to range in the description only:
       Etsy's fields hold one number, and no one piece is that size. */
    if (action === "set_dimensions") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      if (!token) return res.status(401).json({ error: "OAuth token required" });
      const b = req.body || {};
      const id = String(b.listing_id || "").replace(/\D/g, "");
      const unit = ["mm", "cm", "in"].includes(b.unit) ? b.unit : "mm";
      const num = v => { const n = Math.round((parseFloat(v) || 0) * 100) / 100; return n > 0 ? n : 0; };
      const range = !!b.range;
      const side = k => { const a = num(b[k]), z = range ? num(b[k + "To"]) : 0; return !a ? "" : z && z !== a ? `${Math.min(a, z)}–${Math.max(a, z)}` : String(a); };
      const L = num(b.length), W = num(b.width), H = num(b.height);
      if (!id || !L || !W) return res.status(400).json({ error: "listing_id, length and width required" });
      const g = await fetch(`https://openapi.etsy.com/v3/application/listings/${id}`, { headers: authHeaders });
      const cur = await g.json().catch(() => ({}));
      if (!g.ok) return res.status(g.status).json({ error: etsyMessage(cur) || "Couldn't read the listing" });
      const text = ["length", "width", "height"].map(side).filter(Boolean).join(" x ") + " " + unit + (range ? " (each piece varies)" : "");
      const desc = String(cur.description || "");
      const hasDims = /\d+(?:\.\d+)?\s*[x×]\s*\d+(?:\.\d+)?|dimensions?\s*[:\-]?\s*\d|\d+(?:\.\d+)?\s*(?:-\s*\d+(?:\.\d+)?\s*)?(?:mm|cm|inch(?:es)?|in\b|")/i.test(desc);
      if (range && hasDims) return res.status(409).json({ error: "The description already gives a size: change it in the listing instead" });
      const payload = range ? {} : { item_length: L, item_width: W, item_dimensions_unit: unit, ...(H ? { item_height: H } : {}) };
      if (!hasDims) payload.description = `${desc.trimEnd()}\n\nDimensions: ${text}`;
      const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${sid}/listings/${id}`, {
        method: "PATCH", headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      const { data } = await readJsonish(r);
      if (!r.ok) return res.status(r.status).json({ error: `Etsy didn't take the dimensions: ${etsyMessage(data)}` });
      return res.json({ ok: true, text, description: !hasDims });
    }

    // ── update_listing: PATCH listing metadata (title, description, tags, state) ─
    if (action === "update_listing") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      if (!token) return res.status(401).json({ error: "OAuth token required", fix: "Visit /api/etsy-auth?action=start" });
      const { listing_id } = req.query;
      if (!listing_id) return res.status(400).json({ error: "listing_id required" });
      const { title, description, tags, state, materials, taxonomy_id, shop_section_id, should_auto_renew } = req.body || {};
      const payload = {};
      // The fields Raj's drafted fixes change (materials, category, section, auto-renew).
      if (Array.isArray(materials)) payload.materials = [...new Set(materials.map(m => String(etsySafe(m)).trim()).filter(Boolean))].slice(0, 13);
      if (taxonomy_id) payload.taxonomy_id = +taxonomy_id;
      if (shop_section_id) payload.shop_section_id = +shop_section_id;
      if (typeof should_auto_renew === "boolean") payload.should_auto_renew = should_auto_renew;
      if (title !== undefined) payload.title = String(etsySafe(title)).slice(0, 140);
      if (description !== undefined) payload.description = String(etsySafe(description));
      if (state !== undefined) payload.state = state;
      if (Array.isArray(tags)) {
        payload.tags = [...new Set(etsySafeTags(tags).map(t => String(t).trim()).filter(Boolean))].slice(0, 13);
      }
      const url = `https://openapi.etsy.com/v3/application/shops/${sid}/listings/${listing_id}`;

      // Try JSON first — Etsy v3 listing PATCH accepts JSON on current clusters.
      let r = await fetch(url, {
        method: "PATCH",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      let { data } = await readJsonish(r);
      console.log("[etsy update_listing] json PATCH status:", r.status, "etsyMsg:", etsyMessage(data));

      // Fallback to form-encoded only on 4xx that aren't auth errors.
      // Some older Etsy clusters reject JSON body and want form-encoded tags.
      if (!r.ok && r.status !== 401 && r.status !== 403) {
        const form = new URLSearchParams();
        if (payload.title       !== undefined) form.set("title",       payload.title);
        if (payload.description !== undefined) form.set("description", payload.description);
        if (payload.state       !== undefined) form.set("state",       payload.state);
        // Form-encoded Etsy wants a comma-separated list, not a JSON array —
        // sending `["a","b"]` made this fallback fail as surely as the JSON try.
        if (payload.tags        !== undefined) form.set("tags",        payload.tags.join(","));
        if (payload.materials   !== undefined) form.set("materials",   payload.materials.join(","));
        if (payload.taxonomy_id !== undefined) form.set("taxonomy_id", String(payload.taxonomy_id));
        if (payload.shop_section_id !== undefined) form.set("shop_section_id", String(payload.shop_section_id));
        if (payload.should_auto_renew !== undefined) form.set("should_auto_renew", String(payload.should_auto_renew));
        const rf = await fetch(url, {
          method: "PATCH",
          headers: { ...authHeaders, "Content-Type": "application/x-www-form-urlencoded" },
          body: form.toString(),
        });
        const { data: df } = await readJsonish(rf);
        console.log("[etsy update_listing] form PATCH status:", rf.status, "etsyMsg:", etsyMessage(df));
        if (rf.ok) { r = rf; data = df; }
        else if (rf.status !== r.status) { r = rf; data = df; } // use whichever has more info
      }

      if (!r.ok) {
        return res.status(r.status).json({
          error: `Listing update failed: ${etsyMessage(data)}`,
          etsyError: etsyMessage(data),
          details: data,
        });
      }
      return res.json(data);
    }

    // ── update_inventory: update price + quantity via inventory endpoint ──────
    if (action === "update_inventory") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      if (!token) return res.status(401).json({ error: "OAuth token required" });
      const { listing_id } = req.query;
      if (!listing_id) return res.status(400).json({ error: "listing_id required" });
      const { price, quantity } = req.body || {};
      // 1. GET current inventory
      const getR = await fetch(`https://openapi.etsy.com/v3/application/listings/${listing_id}/inventory`, { headers: authHeaders });
      const { data: invData } = await readJsonish(getR);
      if (!getR.ok) {
        return res.status(getR.status).json({
          error: "Failed to fetch inventory",
          etsyError: invData?.error || invData?.message || invData?.detail || null,
          details: invData,
          hint: getR.status === 403
            ? "Token may be missing listings_r scope — re-authorize via /api/etsy-auth?action=start"
            : getR.status === 401
            ? "OAuth token expired or invalid — re-authorize via /api/etsy-auth?action=start"
            : null,
        });
      }
      const inv = invData;
      const parsedPrice = price !== undefined ? Number.parseFloat(price) : undefined;
      const parsedQuantity = quantity !== undefined ? Number.parseInt(quantity, 10) : undefined;
      if (price !== undefined && !Number.isFinite(parsedPrice)) {
        return res.status(400).json({ error: "Price must be a valid number" });
      }
      if (quantity !== undefined && (!Number.isFinite(parsedQuantity) || parsedQuantity < 0)) {
        return res.status(400).json({ error: "Quantity must be a valid non-negative number" });
      }

      const moneyToDecimal = money => {
        if (typeof money === "number") return money;
        const amount = Number(money?.amount ?? 0);
        const divisor = Number(money?.divisor || 100);
        return divisor ? amount / divisor : amount;
      };

      // 2. Modify ALL products/offerings (handles multi-variation listings too).
      // Etsy requires the full inventory payload, but rejects read-only fields from
      // getListingInventory. It also wants offering.price as a decimal, not a Money object.
      const cleanProducts = (inv.products || []).map(prod => ({
        sku: prod.sku || "",
        property_values: (prod.property_values || []).map(pv => {
          const clean = {
            property_id: pv.property_id,
            property_name: pv.property_name,
            scale_id: pv.scale_id ?? null,
            value_ids: Array.isArray(pv.value_ids) ? pv.value_ids : [],
            values: Array.isArray(pv.values) ? pv.values : [],
          };
          return Object.fromEntries(Object.entries(clean).filter(([, v]) => v !== undefined));
        }),
        offerings: (prod.offerings || []).map(offering => {
          const nextPrice = parsedPrice ?? moneyToDecimal(offering.price);
          const clean = {
            quantity: parsedQuantity ?? (offering.quantity ?? 1),
            is_enabled: offering.is_enabled ?? true,
            price: Number(nextPrice.toFixed ? nextPrice.toFixed(2) : Number(nextPrice).toFixed(2)),
          };
          if (offering.readiness_state_id !== undefined) clean.readiness_state_id = offering.readiness_state_id;
          return clean;
        }),
      }));
      if (!cleanProducts.length) return res.status(400).json({ error: "Listing has no Etsy inventory products to update" });

      const inventoryBody = {
        products: cleanProducts,
        price_on_property: inv.price_on_property || [],
        quantity_on_property: inv.quantity_on_property || [],
        sku_on_property: inv.sku_on_property || [],
      };
      if (Array.isArray(inv.readiness_state_on_property)) {
        inventoryBody.readiness_state_on_property = inv.readiness_state_on_property;
      }

      // 3. PUT back as JSON. Some Etsy clusters still expect form-encoded JSON
      // strings, so retry that encoding if Etsy returns the classic JSON-string error.
      const inventoryUrl = `https://openapi.etsy.com/v3/application/listings/${listing_id}/inventory`;
      let putR = await fetch(inventoryUrl, {
        method: "PUT",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(inventoryBody),
      });
      let { text: putText, data: putData } = await readJsonish(putR);
      console.log("[etsy update_inventory] JSON PUT status:", putR.status, "body:", putText.slice(0, 500));

      if (!putR.ok && /json/i.test(etsyMessage(putData))) {
        const formBody = new URLSearchParams({
          products: JSON.stringify(cleanProducts),
          price_on_property: JSON.stringify(inventoryBody.price_on_property),
          quantity_on_property: JSON.stringify(inventoryBody.quantity_on_property),
          sku_on_property: JSON.stringify(inventoryBody.sku_on_property),
        });
        if (Array.isArray(inventoryBody.readiness_state_on_property)) {
          formBody.set("readiness_state_on_property", JSON.stringify(inventoryBody.readiness_state_on_property));
        }
        putR = await fetch(inventoryUrl, {
          method: "PUT",
          headers: { ...authHeaders, "Content-Type": "application/x-www-form-urlencoded" },
          body: formBody.toString(),
        });
        ({ text: putText, data: putData } = await readJsonish(putR));
        console.log("[etsy update_inventory] FORM PUT status:", putR.status, "body:", putText.slice(0, 500));
      }

      if (!putR.ok) {
        return res.status(putR.status).json({
          error: `Inventory update failed: ${etsyMessage(putData)}`,
          details: putData,
        });
      }
      return res.json(putData);
    }

    // ── get_inventory / set_inventory: read or replace a listing's whole inventory.
    // update_inventory only sets one price/quantity on every product; adding or
    // reshaping variation options (e.g. facet choices on the gold wand) needs the
    // full products array. set_inventory checks the listing belongs to this shop,
    // then PUTs the body as given (products + *_on_property), nothing merged.
    if (action === "get_inventory" || action === "set_inventory") {
      if (!token) return res.status(401).json({ error: "OAuth token required" });
      const { listing_id } = req.query;
      if (!/^\d+$/.test(String(listing_id || ""))) return res.status(400).json({ error: "listing_id required" });
      const inventoryUrl = `https://openapi.etsy.com/v3/application/listings/${listing_id}/inventory`;
      if (action === "get_inventory") {
        const r = await fetch(inventoryUrl, { headers: authHeaders });
        const { data } = await readJsonish(r);
        return res.status(r.ok ? 200 : r.status).json(r.ok ? data : { error: etsyMessage(data), details: data });
      }
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      const body = req.body || {};
      if (!Array.isArray(body.products) || !body.products.length) return res.status(400).json({ error: "products[] required" });
      const lr = await fetch(`https://openapi.etsy.com/v3/application/listings/${listing_id}`, { headers: pubHeaders });
      const { data: ld } = await readJsonish(lr);
      if (!lr.ok || String(ld.shop_id) !== String(sid)) return res.status(403).json({ error: `Listing ${listing_id} is not in ${etsyShop().name}` });
      const put = {
        products: body.products,
        price_on_property: body.price_on_property || [],
        quantity_on_property: body.quantity_on_property || [],
        sku_on_property: body.sku_on_property || [],
      };
      if (Array.isArray(body.readiness_state_on_property)) put.readiness_state_on_property = body.readiness_state_on_property;
      const r = await fetch(inventoryUrl, { method: "PUT", headers: { ...authHeaders, "Content-Type": "application/json" }, body: JSON.stringify(put) });
      const { text, data } = await readJsonish(r);
      console.log("[etsy set_inventory]", listing_id, r.status, text.slice(0, 300));
      return res.status(r.ok ? 200 : r.status).json(r.ok ? data : { error: `Inventory update failed: ${etsyMessage(data)}`, details: data });
    }

    return res.status(400).json({ error: "Unknown action. Use: ping, shop, orders, pulse, listing_pulse, published, listing_brief, renewal_queue, renewal_stats, renewal_ledger, renewal_listing, link_check, receipt, complete_order, add_tracking, listings, listings_all, listing_images, listing, upload_listing_image, upload_listing_video, delete_listing_image, delete_listing_video, set_dimensions, update_listing, update_inventory, get_inventory, set_inventory" });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}

/* A listing or renewal fee: what readPublished dates a new listing by, and
   what the renewal queue counts per listing. Etsy Ads and Offsite Ads post
   under names of their own, and tax on a fee isn't the fee. */
const listingFee = (type, ref) => (type.includes("listing") || type.includes("renew") || ref === "listing")
  && !/^(prolist|offsite)|tax|vat|gst/.test(type);

/* Published, not drafted: Etsy charges the $0.20 listing fee the moment a
   listing goes live, against that listing, so the fee record says which piece
   went up and when. A draft has no fee yet, and a renewal is a fee of its own
   kind (renew_expired, renew_sold…), so neither counts. feeTypes is what the
   ledger called its listing fees, for checking. The ledger answers at most 31
   days per request, so a longer stretch is read in 30-day windows. */
async function readPublished({ allPages }, sid, from, to) {
  const windows = [];
  for (let a = from; a < to; a += 30 * 86400) windows.push([a, Math.min(to, a + 30 * 86400)]);
  const ledger = await Promise.all(windows.map(([a, b]) => allPages(o =>
    `https://openapi.etsy.com/v3/application/shops/${sid}/payment-account/ledger-entries?min_created=${a}&max_created=${b}&limit=100&offset=${o}`
  ))).then(chunks => ({ rows: chunks.flat() }), e => ({ error: e.message }));
  const feeTypes = {};
  const published = [];
  const feeSeen = new Set(), entrySeen = new Set();
  const fees = (ledger.rows || []).map(e => ({ e,
    type: String(e.ledger_type || "").toLowerCase(), ref: String(e.reference_type || "").toLowerCase(),
    ts: +e.created_timestamp || +e.create_date || 0,
  })).filter(({ type, ref }) => listingFee(type, ref))
    .sort((a, b) => a.ts - b.ts);
  for (const { e, type, ts } of fees) {
    if (entrySeen.has(e.entry_id)) continue;
    entrySeen.add(e.entry_id);
    feeTypes[type || "?"] = (feeTypes[type || "?"] || 0) + 1;
    const id = String(e.reference_id ?? "");
    if (type.includes("renew") || !(+e.amount < 0) || !id || feeSeen.has(id)) continue;
    feeSeen.add(id);
    published.push({ id, ts });
  }
  return {
    published, feeTypes,
    publishedFrom: !ledger.error && Object.keys(feeTypes).length ? "ledger" : "",
    ...(ledger.error ? { ledgerError: ledger.error } : {}),
  };
}

/* One 30-day window of what Etsy charged, filed the way the renewal queue
   needs it. Amounts are rupees out of the shop: a fee is positive, a refund of
   one negative.
     fees   listing id → [[ts, kind, ₹]] — its listing and renewal fees. kind:
            l listed, x renewed on expiry, s renewed after a sale (Etsy renews a
            multi-quantity listing each time one sells), r another renewal,
            p private listing, f a fee refunded
     tx     transaction id → ₹ — the transaction fee on an item, and the fee for
            each extra unit in the order, less refunds
     rc     receipt id → [processing, shipping fee, offsite ads, other] ₹ — per
            order; the processing fee is filed by payment and mapped to its order
     sales  [receipt, listing, transaction, ₹, qty, ts, share, unit] for the
            orders placed in the window: ₹ is the item's part of the order after
            coupons and refunds (0 if cancelled), share its part of the order's
            items, for splitting an order's own fees between its items, and unit
            its listed price each — what "similar pieces that sold" compares on
     titles listing id → title, for each listing sold in the window
     ads    Etsy Ads (prolist) ₹ — paid for the shop, not for any one listing
   Sales tax Etsy collects from the buyer and pays on is not a cost of ours. */
const RENEW_EPOCH = 1577836800;   // 1 Jan 2020 UTC — window 0 starts here
async function ledgerWindow({ getJson, allPages }, sid, k, nowS) {
  const from = RENEW_EPOCH + k * 30 * 86400, to = from + 30 * 86400;
  if (from > nowS) return { k, from, to, final: true, fees: {}, tx: {}, rc: {}, sales: [], titles: {}, ads: 0 };
  const last = Math.min(to, nowS + 60) - 1;   // the next window starts on `to`
  const base = `https://openapi.etsy.com/v3/application/shops/${sid}`;
  const [ledger, receipts] = await Promise.all([
    allPages(o => `${base}/payment-account/ledger-entries?min_created=${from}&max_created=${last}&limit=100&offset=${o}`),
    allPages(o => `${base}/receipts?${new URLSearchParams({ was_paid: "true", min_created: String(from), max_created: String(last), limit: "100", offset: String(o) })}`),
  ]);
  const r2 = v => Math.round(v * 100) / 100;
  const money = m => m && m.amount != null ? (+m.amount || 0) / (+m.divisor || 100) : 0;
  const fees = {}, tx = {}, rc = {}, payFees = [];
  let ads = 0;
  const addRc = (id, i, v) => { const row = rc[id] || (rc[id] = [0, 0, 0, 0]); row[i] = r2(row[i] + v); };
  const seen = new Set();
  for (const e of ledger) {
    if (seen.has(e.entry_id)) continue;
    seen.add(e.entry_id);
    const type = String(e.ledger_type || "").toLowerCase(), ref = String(e.reference_type || "").toLowerCase();
    const id = String(e.reference_id ?? ""), v = -(+e.amount || 0) / 100, ts = +e.created_timestamp || +e.create_date || 0;
    if (!id || !v) continue;
    if (type.startsWith("prolist")) { ads += v; continue; }
    if (/tax|vat|gst/.test(type)) continue;
    if (ref === "listing" && listingFee(type, ref)) {
      const kind = type.includes("refund") ? "f" : type.includes("private") ? "p" : !type.includes("renew") ? "l"
        : type.includes("sold") ? "s" : type.includes("expire") ? "x" : "r";
      (fees[id] || (fees[id] = [])).push([ts, kind, r2(v)]);
    } else if (ref === "transaction") tx[id] = r2((tx[id] || 0) + v);
    else if (ref === "receipt") addRc(id, type.startsWith("offsite") ? 2 : type.startsWith("shipping") ? 1 : 3, v);
    else if (ref === "processing_fee") payFees.push([id, v]);
  }
  // A processing fee names its payment; one call per hundred says whose order that was.
  const payIds = [...new Set(payFees.map(([id]) => id))];
  const orderOf = {};
  for (let i = 0; i < payIds.length; i += 100) {
    try {
      const d = await getJson(`${base}/payments?payment_ids=${payIds.slice(i, i + 100).join(",")}`);
      for (const p of d.results || []) orderOf[String(p.payment_id)] = String(p.receipt_id);
    } catch {}
  }
  let unplaced = 0;
  for (const [pid, v] of payFees) orderOf[pid] ? addRc(orderOf[pid], 0, v) : (unplaced += v);
  const VOID = ["canceled", "cancelled", "fully refunded", "fully_refunded"];
  const sales = [], titles = {};
  const seenR = new Set();
  for (const r of receipts) {
    const rid = String(r.receipt_id);
    if (seenR.has(rid)) continue;
    seenR.add(rid);
    const lines = (r.transactions || []).filter(t => t.listing_id);
    if (!lines.length) continue;
    const listed = lines.reduce((s, t) => s + money(t.price) * (+t.quantity || 1), 0);
    const refunded = (r.refunds || []).reduce((s, rf) => s + money(rf.amount), 0);
    const items = VOID.includes(String(r.status || "").toLowerCase()) ? 0 : Math.max(0, money(r.subtotal) - refunded);
    for (const t of lines) {
      const share = listed ? money(t.price) * (+t.quantity || 1) / listed : 1 / lines.length;
      sales.push([rid, String(t.listing_id), String(t.transaction_id), r2(items * share), +t.quantity || 1,
        +r.create_timestamp || +r.created_timestamp || 0, Math.round(share * 1e4) / 1e4, r2(money(t.price))]);
      if (t.title) titles[String(t.listing_id)] = String(t.title).slice(0, 80);
    }
  }
  return { k, from, to, final: to < nowS - 7 * 86400, fees, tx, rc, sales, titles, ads: r2(ads), ...(unplaced ? { unplaced: r2(unplaced) } : {}) };
}

/* Up to 100 listings in one call, and the ids Etsy no longer has. Etsy's
   batch read leaves a deleted listing out when others in the call exist, but
   answers 404 ("Not all requested listings exist. Missing listing_ids: …")
   when none do — so a missing id comes back named, never as an error, and the
   rest are read again without the ones it named. */
async function batchListings(getJson, ids, includes = "Images") {
  ids = [...new Set(ids.map(String))].slice(0, 100);
  if (!ids.length) return { results: [], missing: [] };
  try {
    const d = await getJson(`https://openapi.etsy.com/v3/application/listings/batch?listing_ids=${ids.join(",")}${includes ? `&includes=${includes}` : ""}`);
    const results = d.results || [];
    const have = new Set(results.map(l => String(l.listing_id)));
    return { results, missing: ids.filter(id => !have.has(id)) };
  } catch (e) {
    if (e.status !== 404) throw e;
    const named = (String(e.message).match(/Missing listing_ids:\s*([\d,\s]+)/) || [])[1] || "";
    const gone = new Set(named.split(",").map(x => x.trim()).filter(x => ids.includes(x)));
    const rest = ids.filter(id => !gone.has(id));
    if (!gone.size || !rest.length) return { results: [], missing: ids };
    const again = await batchListings(getJson, rest, includes);
    return { results: again.results, missing: [...gone, ...again.missing] };
  }
}

// Picture, title, price and state for up to 100 listings, in one call.
async function briefListings({ getJson }, ids) {
  if (!ids.length) return [];
  const { results } = await batchListings(getJson, ids.slice(0, 100));
  return results.map(l => {
    const img = [...(l.images || [])].sort((a, b) => (a.rank || 0) - (b.rank || 0))[0];
    return { id: String(l.listing_id), title: String(l.title || "").slice(0, 120), state: l.state || "",
      img: img ? img.url_170x135 || img.url_75x75 || img.url_570xN || "" : "",
      price: l.price ? (+l.price.amount || 0) / (+l.price.divisor || 100) : 0, cur: l.price?.currency_code || "" };
  });
}

/* One small queue per request for the home page's reads: at most 4 Etsy calls in
   flight and starts spaced 125ms apart (Etsy allows ~10 a second per app), so
   parallel pages never trip the limit; a 429 waits and retries. */
function etsyQueue(headers) {
  let active = 0, nextStart = 0;
  const waiting = [];
  const slot = () => active < 4 ? (active++, Promise.resolve()) : new Promise(r => waiting.push(r));
  const free = () => { const next = waiting.shift(); next ? next() : active--; };
  const spaced = async () => {
    const at = Math.max(Date.now(), nextStart);
    nextStart = at + 125;
    if (at > Date.now()) await new Promise(s => setTimeout(s, at - Date.now()));
  };
  const getJson = async url => {
    for (let attempt = 0; attempt < 4; attempt++) {
      await slot();
      await spaced();
      let r;
      try { r = await fetch(url, { headers }); } finally { free(); }
      if (r.status === 429) { await new Promise(s => setTimeout(s, 700 * (attempt + 1))); continue; }
      const text = await r.text();
      let data;
      try { data = JSON.parse(text); } catch { data = { raw: text }; }
      if (!r.ok) throw Object.assign(new Error(data?.error || data?.message || data?.detail || "Etsy API error"), { status: r.status });
      return data;
    }
    throw Object.assign(new Error("Etsy is rate-limiting — try again in a minute."), { status: 429 });
  };
  // The first page's count says how many more there are; fetch those together.
  const allPages = async makeUrl => {
    const first = await getJson(makeUrl(0));
    const rows = [...(first.results || [])];
    const total = Math.min(+first.count || rows.length, 3000);
    const offsets = [];
    for (let o = 100; o < total; o += 100) offsets.push(o);
    (await Promise.all(offsets.map(o => getJson(makeUrl(o))))).forEach(p => rows.push(...(p.results || [])));
    return rows;
  };
  // Page in order while the last row of each page still qualifies.
  const pagesWhile = async (makeUrl, more) => {
    const rows = [];
    let count = 0;
    for (let offset = 0; offset < 3000; offset += 100) {
      const d = await getJson(makeUrl(offset));
      const page = d.results || [];
      count = +d.count || count;
      rows.push(...page);
      if (page.length < 100 || !more(page[page.length - 1])) break;
    }
    return { rows, count };
  };
  return { getJson, allPages, pagesWhile };
}

/* Rating, count and the latest written reviews (4 and 5 stars, English,
   at least a sentence). Etsy's API gives no reviewer names, so each is
   credited from its order: first name and last initial ("Paula M."), as
   Etsy itself shows reviewers. A review whose order can't be read is
   credited "Customer". */
const shortName = full => {
  const w = String(full || "").trim().split(/\s+/).filter(x => /^[\p{L}'-]+$/u.test(x));
  if (!w.length) return "";
  const cap = x => x.charAt(0).toUpperCase() + x.slice(1).toLowerCase();
  return w.length > 1 ? `${cap(w[0])} ${w[w.length - 1].charAt(0).toUpperCase()}.` : cap(w[0]);
};
async function storeReviews(res) {
  const key = process.env.ETSY_API_KEY ||
    (process.env.ETSY_KEYSTRING && process.env.ETSY_SHARED_SECRET ? `${process.env.ETSY_KEYSTRING}:${process.env.ETSY_SHARED_SECRET}` : process.env.ETSY_KEYSTRING);
  const sid = process.env.ETSY_SHOP_ID;
  if (!key || !sid) return res.status(503).json({ error: "Etsy not set up" });
  try {
    const token = await getEtsyAccessToken().catch(() => null);
    const get = async (path, auth) => { const r = await fetch(`https://openapi.etsy.com/v3/application/${path}`, { headers: { "x-api-key": key, ...(auth && token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(8000) }); if (!r.ok) throw new Error(`Etsy ${r.status}`); return r.json(); };
    const [shop, page] = await Promise.all([get(`shops/${sid}`), get(`shops/${sid}/reviews?limit=100`)]);
    const kept = (page.results || [])
      .filter(r => r.rating >= 4 && String(r.review || "").trim().length >= 40 && (!r.language || /^en/i.test(r.language)))
      .slice(0, 12);
    // review → transaction → receipt name, one at a time: in parallel, Etsy
    // answers 429 (too many requests) and the reviews go unnamed.
    const names = new Map();
    const pause = () => new Promise(r => setTimeout(r, 150));
    if (token) for (const r of kept) {
      try {
        const t = await get(`shops/${sid}/transactions/${r.transaction_id}`, true);
        await pause();
        const rc = await get(`shops/${sid}/receipts/${t.receipt_id}`, true);
        names.set(r.transaction_id, shortName(rc.name));
      } catch (e) { names.err = e.message; /* credited "Customer" */ }
      await pause();
    }
    console.log(`store_reviews: token ${!!token}, named ${names.size}/${kept.length}${names.err ? `, last error ${names.err}` : ""}`);
    const reviews = kept.map(r => ({ rating: r.rating, text: String(r.review).trim().slice(0, 600), date: new Date((r.created_timestamp || r.create_timestamp) * 1000).toISOString().slice(0, 10), name: names.get(r.transaction_id) || "" }));
    return res.status(200).json({ average: +shop.review_average || 0, count: +shop.review_count || 0, reviews });
  } catch (e) {
    return res.status(502).json({ error: e.message });
  }
}
