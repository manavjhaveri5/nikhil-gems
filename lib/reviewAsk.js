import { createHmac } from "node:crypto";
import { adminClient } from "./auth.js";
import { TZ } from "./outreach.js";
import { reviewAsk } from "./mailTemplates.js";

/* Thank-you + review email for eartheditions.co orders, run from the
   15-minute weekly_tick (api/mail.js).

   An order qualifies once its status is "delivered": set by hand in the ERP,
   or by the daily Mac task that reads each shipped parcel on 17track in
   Chrome and appends "Delivered <d Mon yyyy>." to the order's notes
   (earth-store/scripts/delivery-check.py). The email goes about a day after
   delivery, between 9:00 and 20:00 in the buyer's country, once per order
   ("Review email sent …" in the notes; "No review email" there stops it).

   The link opens eartheditions.co/review, signed with STORE_SYNC_SECRET (the
   store checks it in lib/reviewToken.js). Reviews land in app_rows
   "ee-store-reviews-v1"; each new one is sent to Sir on Telegram. */
const STORE = "https://eartheditions.co";
export const REVIEWS_KEY = "ee-store-reviews-v1";
const PER_TICK = 3;
const DAY = 864e5;

export function reviewToken(number) {
  const key = process.env.STORE_SYNC_SECRET;
  if (!key) return "";
  return createHmac("sha256", key).update(`review:${String(number).toUpperCase()}`).digest("hex").slice(0, 24);
}
export const reviewUrl = number => `${STORE}/review?o=${encodeURIComponent(number)}&t=${reviewToken(number)}`;

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
// When it was delivered: the last "Delivered 2 Dec 2026" in the notes, else when the order last changed.
export function deliveredAt(o) {
  const all = [...String(o.notes || "").matchAll(/Delivered (\d{1,2}) ([A-Z][a-z]{2}) (\d{4})/g)];
  const m = all.at(-1);
  if (m && m[2] in MONTHS) return Date.UTC(+m[3], MONTHS[m[2]], +m[1], 12);
  return Date.parse(o.updated_at || o.created_at) || 0;
}
const daytime = (country, now) => { const h = new Date(now + (TZ[country] ?? 0) * 36e5).getUTCHours(); return h >= 9 && h < 20; };

export function piecesOf(o) {
  return (o.lines || []).map(l => `${l.title}${(+l.qty || 1) > 1 ? ` × ${l.qty}` : ""}`);
}
export function buildMail(o) {
  return reviewAsk({ name: o.name, number: o.number, pieces: piecesOf(o), reviewUrl: reviewUrl(o.number), siteUrl: STORE, logoUrl: process.env.MAIL_LOGO_URL || `${STORE}/logo.png` });
}

// Orders due an email now. `now` and `ignoreHours` are for checking it by hand.
export async function dueOrders(db = adminClient(), { now = Date.now(), ignoreHours = false } = {}) {
  const { data, error } = await db.from("store_orders").select("id,number,name,email,lines,status,notes,shipping,created_at,updated_at")
    .eq("status", "delivered").gte("created_at", new Date(now - 120 * DAY).toISOString());
  if (error) throw new Error(error.message);
  return (data || []).filter(o => {
    if (/^ATY-/i.test(o.number)) return false;   // atyahara.com orders: this email speaks for Earth Editions
    if (/Review email sent|No review email/i.test(o.notes || "")) return false;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(o.email || "").trim())) return false;
    const at = deliveredAt(o);
    if (!(now - at >= 20 * 36e5 && now - at <= 30 * DAY)) return false;
    return ignoreHours || daytime(String(o.shipping?.country || "").toUpperCase(), now);
  });
}

export async function reviewTick({ send, db = adminClient(), now = Date.now() }) {
  const out = { sent: [], errors: [] };
  if (!process.env.STORE_SYNC_SECRET) return { ...out, skipped: "no STORE_SYNC_SECRET" };
  const day = new Date(now).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
  for (const o of (await dueOrders(db, { now })).slice(0, PER_TICK)) {
    // Note it first, so a slow send can't make the next tick send it again.
    const notes = [o.notes, `Review email sent ${day}.`].filter(Boolean).join(" ");
    const { error } = await db.from("store_orders").update({ notes }).eq("id", o.id).eq("status", "delivered");
    if (error) { out.errors.push(`${o.number}: ${error.message}`); continue; }
    const d = await send({ to: String(o.email).trim(), ...buildMail(o) });
    if (d.error) {
      await db.from("store_orders").update({ notes: [o.notes, `Review email failed ${day}: ${String(d.error).slice(0, 120)}. No review email (retry by deleting this note).`].filter(Boolean).join(" ") }).eq("id", o.id);
      out.errors.push(`${o.number}: ${d.error}`);
    } else out.sent.push(o.number);
  }
  try { out.notified = await notifyNewReviews(db); } catch (e) { out.errors.push(`notify: ${e.message}`); }
  return out;
}

// Each review that comes in goes to Sir on Telegram once.
async function notifyNewReviews(db) {
  const { data, error } = await db.from("app_rows").select("id,data").eq("key", REVIEWS_KEY).eq("deleted", false).limit(200);
  if (error) throw new Error(error.message);
  const fresh = (data || []).map(r => r.data).filter(r => r && r.notified === false);
  if (!fresh.length) return 0;
  const { sirTelegram } = await import("./girton.js");
  let n = 0;
  for (const r of fresh.slice(0, 5)) {
    const text = [`New review on eartheditions.co: ${"★".repeat(r.rating)}${"☆".repeat(5 - r.rating)} from ${r.name || r.buyer || "a buyer"} (${r.number})`,
      (r.pieces || []).map(p => p.title).join(", "), r.text ? `"${r.text}"` : "(no text)", r.photo ? `Photo: ${r.photo}` : "",
      "It isn't shown on the site until you approve it."].filter(Boolean).join("\n");
    const t = await sirTelegram(text, db);
    if (t?.error) throw new Error(t.error);
    const { error: e2 } = await db.rpc("app_rows_upsert", { p_key: REVIEWS_KEY, p_item: { ...r, notified: true }, p_prepend: false });
    if (e2) throw new Error(e2.message);
    n++;
  }
  return n;
}
