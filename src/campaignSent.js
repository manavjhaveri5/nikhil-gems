import { loadK, loadKFresh, upsertItemK } from "./utils.js";
import { supabase } from "./supabase.js";

/* Which pieces have already gone out to the list, so the next mailer can see
   them and the same stones aren't sent week after week (Sir, 11 Dec 2026).

   One row per campaign that actually went out:
     { id: "omni:<id>" | "gmail:<id>", via: "omnisend" | "gmail", name, subject,
       sentAt, items: [{ id, title, url, tradeId, stockId }], backfill, note }
   An item's id is the composer's own: a listing id, "trade:<product>" or
   "stock:<card>". Back-filled rows may only know a link, so a piece is matched
   on any of its ids or links. Written at send time (both ways) and back-filled
   from Omnisend and the Gmail send log when the composer opens. */
export const SENT_KEY = "ng-campaign-sent-v1";
const MAIL_SENDS = "mail-sends-v1"; // the Gmail bridge's send log (lib/mailList.js)
const DRAFTS_KEY = "ng-campaign-drafts-v1";

export async function loadSent() {
  const v = await loadK(SENT_KEY).catch(() => null);
  return Array.isArray(v) ? v : [];
}

export const recordSent = row => upsertItemK(SENT_KEY, row, { prepend: true });

/* A link as one key: no scheme, www, query, hash or trailing slash. */
export const normUrl = u => {
  const s = String(u || "").trim().toLowerCase();
  if (!/^https?:\/\//.test(s)) return "";
  const etsy = s.match(/etsy\.com\/(?:[a-z-]+\/)?listing\/(\d+)/);
  if (etsy) return `etsy.com/listing/${etsy[1]}`;
  return s.replace(/^https?:\/\/(www\.)?/, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
};

/* Every key a ledger item can be found by. */
const itemKeys = it => {
  const k = [];
  const id = String(it.id || "");
  if (id.startsWith("trade:")) k.push(`t:${id.slice(6)}`);
  else if (id.startsWith("stock:")) k.push(`s:${id.slice(6)}`);
  else if (id.startsWith("lot:")) k.push(`lot:${id.slice(4)}`);
  else if (id) k.push(`l:${id}`);
  if (it.tradeId) k.push(`t:${it.tradeId}`);
  if (it.stockId) k.push(`s:${it.stockId}`);
  if (it.listingId) k.push(`l:${it.listingId}`);
  const u = normUrl(it.url); if (u) k.push(`u:${u}`);
  return k;
};

/* key → the sends it went out in, newest last. Old stamps written straight
   onto listings (listing.campaigns) count as sends too. */
export function buildSentIndex(ledger, listings = []) {
  const idx = new Map();
  const add = (key, send) => {
    const a = idx.get(key) || [];
    if (!a.some(s => s.id === send.id)) a.push(send);
    idx.set(key, a);
  };
  for (const row of ledger || []) {
    if (!row?.sentAt) continue;
    const send = { id: row.id, name: row.name || "", subject: row.subject || "", sentAt: row.sentAt, via: row.via || "" };
    for (const it of row.items || []) for (const k of itemKeys(it)) add(k, send);
  }
  for (const l of listings || []) {
    for (const c of Array.isArray(l.campaigns) ? l.campaigns : []) {
      if (c?.sentAt) add(`l:${l.id}`, { id: String(c.id || "").includes(":") ? c.id : /^(ms|wk)-/.test(c.id || "") ? `gmail:${c.id}` : `omni:${c.id}`, name: c.name || "", subject: c.subject || "", sentAt: c.sentAt, via: "" });
    }
  }
  return idx;
}

/* The sends a picker row went out in, oldest first, from every key it has. */
export function sentFor(idx, keys) {
  const out = new Map();
  for (const k of keys) for (const s of idx.get(k) || []) {
    // One campaign can reach a piece by two keys; Gmail and Omnisend copies of one mailer stay two sends.
    if (!out.has(s.id)) out.set(s.id, s);
  }
  return [...out.values()].sort((a, b) => String(a.sentAt).localeCompare(String(b.sentAt)));
}

/* ── Back-fill ──────────────────────────────────────────────────────────── */

const draftItems = (state, resolve) => (state?.sel || []).map(id => resolve(id) || { id });
const lotItems = state => (state?.lotSel || []).map(id => ({ id: `lot:${id}` }));

/* Links worth matching, from anything: an Omnisend campaign's JSON or a send's HTML. */
const PIECE_URL = /https?:\/\/(?:www\.)?(?:trade\.eartheditions\.co\/p\/[^"'\s<>)]+|eartheditions\.co\/products\/[^"'\s<>)]+|etsy\.com\/(?:[a-z-]+\/)?listing\/\d+[^"'\s<>)]*)/gi;
const urlsIn = v => {
  const out = new Set();
  const walk = x => {
    if (typeof x === "string") { for (const m of x.match(PIECE_URL) || []) out.add(m.replace(/&amp;/g, "&")); }
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") Object.values(x).forEach(walk);
  };
  walk(v);
  return [...out];
};
const isOmniSent = c => {
  const st = String(c?.status || "").toLowerCase();
  const started = c?.startedAt || c?.sentAt;
  if (["draft", "paused", "scheduled", ""].includes(st) && !started) return false;
  return /sent|sending|finish|progress|started|complete/.test(st) || !!started;
};

/* Run when the composer opens. Adds a ledger row for any campaign that went
   out and isn't in it yet; returns { added, notes }. Never sends anything:
   it only reads Omnisend and the Gmail log.
   - Gmail: every send in the log that went to someone. A send made from an
     ERP draft takes the draft's picked ids; the weekly opt-in emails only
     kept their links, which are matched to pieces by URL.
   - Omnisend: an ERP draft pushed there and then sent from Omnisend takes the
     draft's picked ids; other sent campaigns are read for product links. */
export async function backfillSent({ omni, resolve = () => null }) {
  const ledger = await loadKFresh(SENT_KEY).catch(() => null);
  const have = new Set((Array.isArray(ledger) ? ledger : []).map(r => r.id));
  const drafts = (await loadKFresh(DRAFTS_KEY).catch(() => null)) || [];
  const draftById = new Map(drafts.map(d => [d.id, d]));
  const draftByOmni = new Map(drafts.filter(d => d.omnisendId).map(d => [d.omnisendId, d]));
  const added = [], notes = [];
  const put = async row => { if (have.has(row.id)) return; have.add(row.id); await recordSent(row); added.push(row); };

  // Gmail bridge sends.
  try {
    const { data, error } = await supabase.from("app_rows")
      .select("id, status:data->>status, subject:data->>subject, createdAt:data->>createdAt, startedAt:data->>startedAt, updatedAt:data->>updatedAt, draftId:data->>draftId, links:data->links, sent:data->sent, meta:data->meta")
      .eq("key", MAIL_SENDS).eq("deleted", false).limit(500);
    if (error) throw new Error(error.message);
    for (const s of data || []) {
      // sent: { email: { at, threadId, messageId } } — anyone in it got the email.
      const times = Object.values(s.sent || {}).map(v => typeof v === "string" ? v : v?.at).filter(Boolean).sort();
      const went = times.length > 0;
      if (!went || have.has(`gmail:${s.id}`)) continue;
      const d = s.draftId && draftById.get(s.draftId);
      const items = d ? [...draftItems(d.state, resolve), ...lotItems(d.state)]
        : Object.entries(s.links || {}).filter(([u]) => !/youtu/.test(u)).map(([url, title]) => ({ url, title }));
      await put({ id: `gmail:${s.id}`, via: "gmail", name: s.meta?.weekly ? `Weekly new pieces ${s.meta.weekly}` : (d?.name || ""), subject: s.subject || "",
        sentAt: times[0] || s.startedAt || s.updatedAt || s.createdAt, items, backfill: true,
        note: d ? "from its ERP draft" : "matched by the links in the email" });
    }
  } catch (e) { notes.push(`Gmail log: ${e.message}`); }

  // Omnisend.
  if (omni) {
    const seen = new Set();
    const one = async (id, listed) => {
      if (!id || seen.has(id) || have.has(`omni:${id}`)) return;
      seen.add(id);
      let c = listed;
      const d = draftByOmni.get(id);
      if (d || !listed) c = (await omni({ action: "campaign", campaignId: id }).catch(() => null))?.campaign || listed;
      if (!c || !isOmniSent(c)) return;
      const sentAt = c.startedAt || c.sentAt || c.endedAt || c.updatedAt || c.createdAt || d?.updatedAt;
      if (d) {
        await put({ id: `omni:${id}`, via: "omnisend", name: d.name || c.name || "", subject: c.content?.email?.subject || d.subject || "", sentAt,
          items: [...draftItems(d.state, resolve), ...lotItems(d.state)], backfill: true, note: "from its ERP draft" });
        return;
      }
      const full = listed ? (await omni({ action: "campaign", campaignId: id }).catch(() => null))?.campaign : c;
      const urls = urlsIn(full || {});
      await put({ id: `omni:${id}`, via: "omnisend", name: c.name || "", subject: c.subject || c.content?.email?.subject || "", sentAt,
        items: urls.map(url => ({ url })), backfill: true,
        note: urls.length ? "matched by the links in the campaign" : "Omnisend gave no product links for this campaign: its pieces couldn't be matched" });
    };
    for (const d of drafts) if (d.omnisendId && d.status !== "sent") await one(d.omnisendId).catch(e => notes.push(`Omnisend ${d.omnisendId}: ${e.message}`));
    try {
      let after;
      for (let page = 0; page < 5; page++) {
        const r = await omni({ action: "campaigns", limit: 100, after });
        for (const c of r.campaigns || []) if (c.channel !== "sms" && isOmniSent(c)) await one(c.id, c).catch(e => notes.push(`Omnisend ${c.id}: ${e.message}`));
        after = r.after;
        if (!r.hasMore || !after || !(r.campaigns || []).length) break;
      }
    } catch (e) { notes.push(`Omnisend list: ${e.message}`); }
  }
  return { added, notes };
}
