import { createHmac } from "node:crypto";
import { adminClient } from "./auth.js";

/* Stats for Gmail campaigns: who opened, who clicked what, replies, unsubscribes
   and bounces, per send. Opens come from a 1×1 picture at the bottom of each
   email. They are approximate: Apple Mail loads every picture on delivery (so
   some "opens" are just the phone), and people who block pictures never count.
   Clicks (mail-clicks-v1, lib/mailList.js) are the solid number. */
export const OPENS = "mail-opens-v1";
const CLICKS = "mail-clicks-v1", SENDS = "mail-sends-v1";
const PUBLIC = "https://studio.eartheditions.co";
const OK_EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const norm = e => String(e || "").trim().toLowerCase();
const now = () => new Date().toISOString();
function secret() {
  const s = process.env.MAIL_UNSUB_SECRET || process.env.GMAIL_BRIDGE_SECRET;
  if (!s) throw new Error("No secret for mail links");
  return s;
}
const openSig = (sid, email) => createHmac("sha256", secret()).update(`o:${sid}:${norm(email)}`).digest("hex").slice(0, 16);
export const openUrl = (sid, email) =>
  `${PUBLIC}/api/mail?action=o&s=${encodeURIComponent(sid)}&e=${Buffer.from(norm(email)).toString("base64url")}&t=${openSig(sid, email)}`;
export const openPixel = (sid, email) =>
  `<img src="${openUrl(sid, email).replace(/&/g, "&amp;")}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0">`;
export function readOpenParams(q) {
  try {
    const email = norm(Buffer.from(String(q.e || ""), "base64url").toString("utf8"));
    const sid = String(q.s || "");
    if (!OK_EMAIL.test(email) || !sid) return null;
    return openSig(sid, email) === String(q.t || "") ? { sid, email } : null;
  } catch { return null; }
}
export const PIXEL_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

// One row per person per send: first and last open, and how many times.
export async function recordOpen({ sid, email }, ua = "", db = adminClient()) {
  const id = `${sid}:${email}`;
  const { data } = await db.from("app_rows").select("data").eq("key", OPENS).eq("id", id).maybeSingle();
  const at = now();
  const was = data?.data;
  const row = was ? { ...was, last: at, count: (was.count || 1) + 1 } : { id, sid, email, first: at, last: at, count: 1, ua: String(ua).slice(0, 120) };
  const { error } = await db.rpc("app_rows_upsert", { p_key: OPENS, p_item: row, p_prepend: false });
  if (error) throw new Error(error.message);
}

async function rowsFor(db, key, sids) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("app_rows").select("data").eq("key", key).eq("deleted", false).in("data->>sid", sids).range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []).map(r => r.data));
    if (!data || data.length < 1000) return out;
  }
}
// Per send: how many people opened (for the summary list).
export async function openStats(sids, db = adminClient()) {
  const out = {};
  if (!sids.length) return out;
  for (const r of await rowsFor(db, OPENS, sids)) out[r.sid] = (out[r.sid] || 0) + 1;
  return out;
}

const hostPath = u => { try { const x = new URL(u); return (x.hostname.replace(/^www\./, "") + x.pathname).replace(/\/$/, ""); } catch { return u; } };

/* The full log for one send: totals, every link with its clicks, and one line
   per person (sent, opened, clicked, replied, unsubscribed, bounced). */
export async function campaignStats(id, db = adminClient()) {
  const { data } = await db.from("app_rows").select("data").eq("key", SENDS).eq("id", id).maybeSingle();
  const s = data?.data;
  if (!s) throw new Error("No such send");
  const [opens, clicks] = await Promise.all([rowsFor(db, OPENS, [id]), rowsFor(db, CLICKS, [id])]);
  const sentTo = Object.keys(s.sent || {});
  const inSend = new Set((s.recipients || []).map(norm));
  const people = new Map();
  const P = e => { e = norm(e); if (!people.has(e)) people.set(e, { email: e, sentAt: s.sent?.[e]?.at || null }); return people.get(e); };
  for (const e of sentTo) P(e);
  for (const o of opens) Object.assign(P(o.email), { openedAt: o.first, opens: o.count || 1 });
  const links = {};
  for (const c of clicks) {
    const p = P(c.email);
    p.clicks = c.clicks.length; p.clickedAt = c.clicks[0]?.at;
    p.clicked = [...new Set(c.clicks.map(k => k.title || hostPath(k.url)))];
    const seen = new Set();
    for (const k of c.clicks) {
      const L = links[k.url] ||= { url: k.url, title: k.title || s.links?.[k.url] || hostPath(k.url), clicks: 0, people: 0 };
      L.clicks++;
      if (!seen.has(k.url)) { seen.add(k.url); L.people++; }
    }
  }
  for (const r of s.replies || []) { const p = P(r.matched || r.email); p.reply = { kind: r.kind, at: r.at, snippet: r.snippet, url: r.url }; }
  for (const e of s.unsubs || []) P(e).unsub = true;
  for (const e of s.bounces || []) P(e).bounced = true;
  for (const e of Object.keys(s.failed || {})) P(e).failed = String(s.failed[e]?.error || s.failed[e] || "failed").slice(0, 120);
  const real = p => p.reply && p.reply.kind !== "auto" ? 1 : 0;
  const list = [...people.values()].sort((a, b) =>
    (real(b) - real(a)) || ((b.clicks || 0) - (a.clicks || 0)) || ((b.opens || 0) - (a.opens || 0)) || a.email.localeCompare(b.email));
  for (const p of list) if (!inSend.has(p.email)) p.fromLink = true;
  const realReplies = (s.replies || []).filter(r => r.kind !== "auto");
  const n = sentTo.length;
  const pct = x => n ? Math.round(x / n * 1000) / 10 : 0;
  const readers = list.filter(p => !p.fromLink), visitors = list.filter(p => p.fromLink);
  const opened = readers.filter(p => p.openedAt).length, clicked = readers.filter(p => p.clicks).length;
  // Opens by hour since sending, so it's clear when people read it.
  const byDay = {};
  for (const o of opens) { const d = new Date(Date.parse(o.first) + 5.5 * 36e5).toISOString().slice(0, 10); byDay[d] = (byDay[d] || 0) + 1; }
  return {
    id, subject: s.subject, status: s.status, startedAt: s.startedAt || s.createdAt, finishedAt: s.finishedAt || null,
    totals: {
      audience: (s.recipients || []).length, sent: n, failed: Object.keys(s.failed || {}).length, skipped: Object.keys(s.skipped || {}).length,
      opened, openRate: pct(opened), clicked, clickRate: pct(clicked), clicks: clicks.reduce((a, c) => a + c.clicks.length, 0),
      replies: realReplies.length, interested: realReplies.filter(r => r.kind === "interested").length,
      unsubs: (s.unsubs || []).length, bounces: (s.bounces || []).length,
      linkVisitors: visitors.length, linkClicked: visitors.filter(p => p.clicks).length,
      opensTracked: opens.length > 0 || Date.parse(s.startedAt || s.createdAt || 0) > Date.parse("2026-12-19T16:00:00Z"),
    },
    links: Object.values(links).sort((a, b) => b.people - a.people || b.clicks - a.clicks),
    opensByDay: Object.entries(byDay).sort(),
    people: list,
  };
}

/* ── The latest catalogue as a web page ────────────────────────────────────
   Cold-outreach follow-ups link here (lib/outreach.js), so a shop that isn't on
   the list yet still sees what the list got this week. The link is signed per
   lead, so their visit and clicks land in that send's stats like a reader's;
   without a signature the page still shows, untracked. Always the newest
   catalogue that actually went out (not the weekly retail email). */
const catSig = email => createHmac("sha256", secret()).update(`cat:${norm(email)}`).digest("hex").slice(0, 16);
export const catalogueUrl = (email = "") => email
  ? `${PUBLIC}/api/mail?action=cat&e=${Buffer.from(norm(email)).toString("base64url")}&t=${catSig(email)}`
  : `${PUBLIC}/api/mail?action=cat`;
export function readCatalogueParams(q) {
  try {
    const email = norm(Buffer.from(String(q.e || ""), "base64url").toString("utf8"));
    return OK_EMAIL.test(email) && catSig(email) === String(q.t || "") ? email : "";
  } catch { return ""; }
}
export async function latestCatalogue(db = adminClient()) {
  const { data, error } = await db.from("app_rows").select("data").eq("key", SENDS).eq("deleted", false).order("pos", { ascending: true }).limit(20);
  if (error) throw new Error(error.message);
  return (data || []).map(r => r.data).find(s => !s.meta?.weekly && ["sending", "done"].includes(s.status) && Object.keys(s.sent || {}).length >= 20) || null;
}
export async function catalogueHtml(email = "", db = adminClient()) {
  const s = await latestCatalogue(db);
  if (!s) return null;
  const { personalHtml, fillName } = await import("./mailList.js");
  if (email) return personalHtml(s, email, null, { track: true });
  // Untracked: no unsubscribe (they aren't on the list) and plain links.
  return fillName(s.html.replace(/\[\[(unsubscribe|preference)_link\]\]/g, "https://trade.eartheditions.co/apply"), null);
}
