import { adminClient } from "./auth.js";
import { atyOrderShipped } from "./mailTemplates.js";

/* The "your order has shipped" email for atyahara.com orders.

   Ship & email buyer (Listing Manager → Orders) sends it straight away. This
   sweep, run from the 15-minute weekly_tick (api/mail.js), is the safety net:
   an ATY- order whose tracking number was typed in Store → Orders, or whose
   email failed, still gets it. A sent email is written in the order's notes
   with its tracking number, so a buyer gets one per number. "No shipped
   email" in the notes stops it. */
const SINCE = "2026-12-25T00:00:00Z";   // orders from the new checkout's launch on
const SETTLE = 10 * 60e3;               // time to fix a typo, and for the Ship button to finish its own send
const TRIES = 3;

export const wasMailed = (notes, tracking) => {
  const sent = String(notes || "").match(/Shipped email sent [^()]*\([^)]*\)/g) || [];
  return sent.some(s => s.slice(0, -1).split(/[\s(]+/).includes(String(tracking).trim()) || s.includes(` ${String(tracking).trim()})`));
};

export function shippedMail(o, { carrier = "", tracking, trackingUrl, note = "" }) {
  const pieces = (o.lines || []).map(l => `${l.title}${(+l.qty || 1) > 1 ? ` × ${l.qty}` : ""}`);
  return atyOrderShipped({ name: o.name, number: o.number, pieces, carrier, tracking, trackingUrl, note,
    cod: o.gateway === "cod" ? `₹${Math.round(+o.total || 0).toLocaleString("en-IN")}` : "",
    siteUrl: "https://atyahara.com", logoUrl: "https://atyahara.com/img/logo-gold.png" });
}

const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || "").trim());
const canShip = o => ["paid", "packed", "shipped"].includes(o.status) || (o.gateway === "cod" && o.status === "pending");
export function isDue(o, now = Date.now()) {
  const t = String(o.tracking || "").trim(), notes = String(o.notes || "");
  return /^ATY-/i.test(o.number) && !!t && canShip(o) && !wasMailed(notes, t) && !/No shipped email/i.test(notes)
    && (notes.match(new RegExp(`Shipped email failed \\(${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`, "g")) || []).length < TRIES
    && now - Date.parse(o.updated_at || 0) >= SETTLE;
}

export async function shippedSweep({ send, linkFor, tell, db = adminClient(), now = Date.now() }) {
  const out = { sent: [], failed: [] };
  const { data, error } = await db.from("store_orders").select("id,number,name,email,lines,status,tracking,notes,gateway,total,updated_at")
    .ilike("number", "ATY-%").gte("created_at", SINCE).neq("tracking", "").limit(300);
  if (error) throw new Error(error.message);
  const due = (data || []).filter(o => isDue(o, now)).slice(0, 5);
  if (!due.length) return out;
  // The courier and link typed on the Ship step, and orders cancelled in the ERP.
  const { data: row, error: e2 } = await db.from("app_data").select("value").eq("key", "ng-orders-v1").single();
  if (e2) throw new Error(e2.message);
  const v = typeof row.value === "string" ? JSON.parse(row.value) : row.value;
  const all = Array.isArray(v) ? v : (v?.items || v?.orders || []);
  const day = new Date(now).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
  for (const o of due) {
    const rows = all.filter(x => x.platform === "store" && String(x.platform_order_id) === o.number);
    if (rows.length && rows.every(x => /^cancel/i.test(x.status || ""))) continue;
    const tracking = String(o.tracking).trim();
    const hit = rows.find(x => String(x.tracking_number || x.tracking_code || "").trim() === tracking) || {};
    const carrier = hit.carrier_name && hit.carrier_name !== "other" ? hit.carrier_name : "";
    const trackingUrl = /^https:\/\//i.test(hit.tracking_url || "") ? hit.tracking_url : linkFor(carrier, tracking);
    const to = String(o.email || "").trim();
    const d = validEmail(to) ? await send({ to, ...shippedMail(o, { carrier, tracking, trackingUrl }), aty: true, replyTo: process.env.ATY_MAIL_REPLY_TO || "shop.atyahara@outlook.com" })
      : { error: "no valid buyer email" };
    const line = d.error ? `Shipped email failed (${tracking}) ${day}: ${String(d.error).slice(0, 100)}.` : `Shipped email sent ${day} (${carrier || "carrier"} ${tracking}).`;
    const notes = [o.notes, line].filter(Boolean).join(" ");
    const { error: e3 } = await db.from("store_orders").update({ notes, ...(d.error ? {} : { status: "shipped" }) }).eq("id", o.id);
    if (e3) { out.failed.push(`${o.number}: ${e3.message}`); if (!d.error) throw new Error(`${o.number} was emailed but its note could not be saved`); }
    if (!d.error) { out.sent.push(o.number); continue; }
    out.failed.push(`${o.number}: ${d.error}`);
    if (notes.split(`Shipped email failed (${tracking})`).length - 1 >= TRIES && tell)
      await Promise.resolve(tell(`The shipped email for ${o.number} did not go out after ${TRIES} tries (${String(d.error).slice(0, 100)}). Tracking number: ${tracking}. Please message the buyer.`)).catch(() => { });
  }
  return out;
}
