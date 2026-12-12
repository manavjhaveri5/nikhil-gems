import { createHash, randomBytes } from "node:crypto";
import { adminClient } from "./auth.js";
import { tradeApproved } from "./mailTemplates.js";

/* The trade approval email, done on the server (Sir, 11 Dec 2026: "it should do it automatically").

   Before this, Approve on the Trade page wrote the status from the browser and then asked
   api/mail to send the email. When either step failed (an expired sign-in that updated no
   rows, or the mail function being down, as on 10 Dec), the buyer never heard anything.

   approveBuyer: opens the account, makes a fresh set-password link (only its hash is
   stored, as the trade site expects), emails it, and checks each step actually happened.
   Each new link keeps the older unexpired ones working (prefs.invite_prev).
   inviteSweep: runs from the 15-minute weekly_tick. Any approved buyer without a password
   whose welcome email isn't recorded as sent gets one, so a failure fixes itself. */

const SITE = "https://trade.eartheditions.co";
const LOG = "trade-invite-mails-v1";          // app_rows: one row per buyer email, the last welcome mail
const LOGO = () => process.env.MAIL_LOGO_URL || "https://eartheditions.co/logo.png";

async function logMail(db, email, item) {
  await db.rpc("app_rows_upsert", { p_key: LOG, p_item: { id: email.toLowerCase(), email, ...item }, p_prepend: false });
}

export async function approveBuyer({ id, email, siteUrl = SITE, sendTx, by = "" }, db = adminClient()) {
  let qy = db.from("trade_buyers").select("id,email,name,company,status,has_password,approved_at,invite_hash,invite_expires,prefs");
  qy = id ? qy.eq("id", id) : qy.ilike("email", String(email || ""));
  const { data: b, error } = await qy.maybeSingle();
  if (error) throw new Error(error.message);
  if (!b) throw new Error("No such trade buyer");
  const now = new Date().toISOString();
  // Someone who already set a password (a paused account) is just switched back on.
  if (b.has_password) {
    const { data: up, error: e2 } = await db.from("trade_buyers").update({ status: "approved" }).eq("id", b.id).select("id");
    if (e2 || !up?.length) throw new Error(e2?.message || "Couldn't save the approval");
    return { ok: true, reactivated: true, buyer: b };
  }
  const token = randomBytes(24).toString("base64url");
  /* A new link must not kill the one already in the buyer's inbox (12 Dec: Pasmii and FieldStones
     opened the first email after the sweep had sent a second, and got "link expired").
     Earlier unexpired links are kept in prefs.invite_prev; the trade site accepts them too,
     and set_password clears prefs. */
  const prefs = { ...(b.prefs || {}) };
  if (b.invite_hash && b.invite_expires && Date.parse(b.invite_expires) > Date.now())
    prefs.invite_prev = [b.invite_hash, ...(prefs.invite_prev || [])].filter((h, i, a) => a.indexOf(h) === i).slice(0, 5);
  const patch = { status: "approved", approved_at: b.approved_at || now, invite_hash: createHash("sha256").update(token).digest("hex"), invite_expires: new Date(Date.now() + 14 * 864e5).toISOString(), prefs };
  const { data: up, error: e3 } = await db.from("trade_buyers").update(patch).eq("id", b.id).select("id");
  if (e3 || !up?.length) throw new Error(e3?.message || "Couldn't save the approval");
  const site = String(siteUrl || SITE).replace(/\/+$/, "");
  const link = `${site}/set-password?t=${token}`;
  const mail = tradeApproved({ name: b.name, setupUrl: link, siteUrl: site, logoUrl: LOGO() });
  const d = await sendTx({ to: b.email, ...mail });
  await logMail(db, b.email, { at: now, ok: !d.error, error: d.error || "", by });
  const { invite_hash, invite_expires, prefs: _p, ...pub } = { ...b, ...patch };
  return { ok: true, emailed: !d.error, emailError: d.error || "", link, buyer: pub };
}

// Approved, no password yet, approved in the last 30 days, and no successful welcome mail on record.
export async function inviteSweep({ sendTx, max = 5 } = {}, db = adminClient()) {
  const since = new Date(Date.now() - 30 * 864e5).toISOString();
  const { data: bs, error } = await db.from("trade_buyers").select("id,email,approved_at").eq("status", "approved").eq("has_password", false).gte("approved_at", since);
  if (error) throw new Error(error.message);
  if (!bs?.length) return { checked: 0, sent: [] };
  const { data: logs } = await db.from("app_rows").select("id,data").eq("key", LOG).in("id", bs.map(b => b.email.toLowerCase()));
  const done = new Map((logs || []).map(r => [r.id, r.data]));
  const sent = [], failed = [];
  for (const b of bs) {
    const l = done.get(b.email.toLowerCase());
    if (l?.ok) continue;
    if (l && Date.now() - Date.parse(l.at) < 3 * 36e5) continue;   // a failed try waits 3 h before the next
    if (sent.length + failed.length >= max) break;
    try { const r = await approveBuyer({ id: b.id, sendTx, by: "sweep" }, db); (r.emailed ? sent : failed).push(b.email); }
    catch (e) { failed.push(`${b.email}: ${e.message}`); }
  }
  return { checked: bs.length, sent, failed };
}
