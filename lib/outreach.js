import { adminClient } from "./auth.js";

/* Wholesale outreach sends from the ERP (Outreach page → select → Send).

   Mail goes out through the Gmail bridge (scripts/gmail-bridge.gs), so every
   email leaves from the real mailbox, sits in its Sent folder, and replies land
   there. Only a lead's own stored draft or follow-up can be sent, never free text,
   and only one lead per call: the page paces the calls. A bulk-mail service is
   deliberately not used: their terms forbid cold email, and a suspension there
   would also stop the store's order emails.

   Before a first email: is this shop already known? Trade buyers, store
   customers and orders, our mailing list, other outreach leads already
   contacted, and any Gmail thread to or from the address or its domain. Any hit
   moves the lead to "Skipped" with the reason, and nothing is sent.
   Before a follow-up: has the shop replied, or did the first email bounce?

   Replies are also read automatically (outreachScan: the 07:00 inbox job, whenever
   the Outreach page opens, and before each follow-up). "Sign me up" goes straight
   onto our mailing list as a trade prospect, "no thanks" is never written to again, a
   bounce is marked, and any other reply stops the follow-ups for Sejal to answer. */

const KEY = "outreach-leads-v1";
const FREE = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|gmx|web|t-online|btinternet|bigpond|xtra|orange|free|libero|wanadoo|comcast|att|verizon|nifty|docomo|ezweb|softbank|i\.softbank|au|ocn|so-net|biglobe|excite)\./i;
const NO_COLD_EMAIL = new Set(["DE", "AT"]);
export const CAP = { first: 50, total: 150 };   // new shops a day; all emails a day incl. follow-ups (Sir, 10 Dec 2026: 20–50 new a day)
const OK_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SIGN_UP = /sign (me |us )?up|subscribe|mailing list|trade list|add (me|us)|登録希望|登録をお願い|訂閱|我要訂閱/i;
const NOT_SIGN_UP = /(don'?t|do not|no need to|please don'?t) (sign|subscribe|add)|unsubscribe|no thanks|not interested|remove (me|us)|不用了|不需要|配信停止|今後のご連絡は不要|お断り|取消訂閱/i;

const SCAN_KEY = "outreach-scan-v1";
// Only their own words: cut the reply at the quoted email below it.
function ownWords(t) {
  t = String(t || "");
  const cuts = [/ wrote:/i, /-{2,}\s*Original/i, /\bFrom: /, /\bSent from my/i, / > /, /書きました/, /のメッセージ:/];
  let end = t.length;
  for (const re of cuts) { const m = re.exec(t); if (m && m.index < end) { end = m.index; if (/wrote/i.test(m[0])) { const on = t.lastIndexOf("On ", end); if (on >= 0) end = on; } } }
  return t.slice(0, end).trim();
}
// Auto-responders (out of office, help-desk tickets) aren't answers: follow-ups carry on.
// Strong markers always mean an auto-reply; polite openers ("Thank you for reaching out") only when
// the message doesn't speak to Sejal, because people write those too (キラリ石, 26 Nov 2026).
const AUTO = /out of (the )?office|auto(matic|mated)?[- ]?(reply|response|generated)|do not reply|no-?reply|away (from|until)|on (holiday|vacation|leave)|(support )?ticket (#|no|number)|自動(返信|応答|送信|配信)|このメールは自動|自動回覆|自動回复/i;
const AUTO_WEAK = /thanks? (you )?for (contacting|reaching out|your (e-?mail|message|inquiry|enquiry))|we('ll| will) (get back|respond|reply)|お問い合わせ(ありがとう|いただき)|受け付けました/i;
const PERSONAL = /sejal|セジャル|earth editions|ご担当|[?？]/i;   // they wrote to us, or asked something
// What a reply means: "list" (sign me up), "no" (stop writing), "auto" (an auto-responder), or "reply" (Sejal answers).
export function readReply(text) {
  const t = ownWords(text);
  if ((AUTO.test(t) || (AUTO_WEAK.test(t) && !PERSONAL.test(t))) && !SIGN_UP.test(t)) return "auto";
  if (NOT_SIGN_UP.test(t)) return "no";
  if (SIGN_UP.test(t)) return "list";
  return "reply";
}

const istDay = () => new Date(Date.now() + 5.5 * 36e5).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const gmailDay = d => d.replace(/-/g, "/");
const domainOf = e => { const d = String(e).split("@")[1] || ""; return d && !FREE.test(d) ? d.toLowerCase() : ""; };

async function getLead(db, id) {
  const { data, error } = await db.from("app_rows").select("data").eq("key", KEY).eq("id", String(id)).eq("deleted", false).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Lead not found");
  return data.data;
}
async function saveLead(db, l) {
  const item = { ...l, updated_at: new Date().toISOString() };
  const { error } = await db.rpc("app_rows_upsert", { p_key: KEY, p_item: item, p_prepend: false });
  if (error) throw new Error(error.message);
  return item;
}
const logged = (l, what, via = "email", extra = {}) => ({ ...l, ...extra, history: [...(l.history || []), { day: istDay(), what, via }] });

async function sentToday(db) {
  const today = istDay();
  const { data, error } = await db.from("app_rows").select("data").eq("key", KEY).eq("deleted", false).contains("data", { history: [{ day: today }] });
  if (error) throw new Error(error.message);
  let first = 0, total = 0;
  for (const r of data || []) for (const h of r.data.history || []) {
    if (h.day !== today || h.via !== "email") continue;
    if (h.what === "sent") { first++; total++; } else if (/^followup/.test(h.what)) total++;
  }
  return { first, total };
}

/* Every place this shop could already be known from. Returns reasons; empty means new. */
export async function knownBefore({ db = adminClient(), bridge, lead }) {
  const email = String(lead.email || "").trim().toLowerCase(), dom = domainOf(email);
  const why = [];
  if (!email) return why;
  for (const [table, label] of [["trade_buyers", "a trade buyer"], ["store_customers", "a store customer"], ["store_orders", "on a store order"]]) {
    let q = db.from(table).select("email").limit(1);
    q = dom ? q.or(`email.ilike.${email},email.ilike.%@${dom}`) : q.ilike("email", email);
    const { data } = await q;
    if (data?.length) why.push(`already ${label} (${data[0].email})`);
  }
  const { data: others } = await db.from("app_rows").select("data").eq("key", KEY).eq("deleted", false).neq("id", lead.id)
    .or(`data->>email.ilike.${email}${dom ? `,data->>email.ilike.%@${dom}` : ""}`).limit(5);
  const contacted = (others || []).map(r => r.data).find(o => !["new", "skip"].includes(o.stage));
  if (contacted) why.push(contacted.stage === "ours" ? `already our customer (${contacted.name})` : `already contacted as ${contacted.name}`);
  // The ERP's own Gmail mailing list (Japan list, trade and show customers, store sign-ups).
  const { data: listed } = await db.from("app_rows").select("data").eq("key", "mail-contacts-v1").eq("deleted", false)
    .or(`data->>email.ilike.${email}${dom ? `,data->>email.ilike.%@${dom}` : ""}`).limit(1);
  if (listed?.length) why.push(`on our mailing list (${listed[0].data.email})`);
  if (bridge) {
    const who = [email, ...(dom ? [dom] : [])];
    const q = who.map(w => `from:${w} OR to:${w}`).join(" OR ");
    const d = await bridge({ action: "search", q: `(${q}) in:anywhere`, max: 1 });
    const t = d.threads?.[0];
    if (t) why.push(`Gmail already has "${String(t.subject || "(no subject)").slice(0, 60)}" with them`);
  }
  return why;
}

/* Sends one lead's first email or its due follow-up. Answers { lead, sent, skipped?, why? }. */
export async function outreachSend({ bridge, id, skipReplyCheck = false }) {
  const db = adminClient();
  let l = await getLead(db, id);
  const email = String(l.email || "").trim(), today = istDay();
  if (!OK_EMAIL.test(email)) throw new Error(`${l.name} has no email address`);
  if (NO_COLD_EMAIL.has(l.country)) throw new Error(`${l.name} is in ${l.country}: Instagram DM only, no cold email`);
  const fu = (l.followups || [])[l.followups_sent || 0];
  const first = l.stage === "new";
  const followup = ["sent", "followed_up"].includes(l.stage) && l.sent_via === "email" && fu && l.next_followup && l.next_followup <= today;
  if (!first && !followup) throw new Error(`${l.name} has nothing due to send (${l.stage})`);
  const used = await sentToday(db);
  if (used.total >= CAP.total) throw new Error(`Today's limit of ${CAP.total} emails is reached`);
  if (first && used.first >= CAP.first) throw new Error(`Today's limit of ${CAP.first} new shops is reached`);

  if (first) {
    const why = await knownBefore({ db, bridge, lead: l });
    if (why.length) {
      l = await saveLead(db, logged(l, "skip: known", "", { stage: "skip", next_followup: null, note: [l.note, `Not sent: ${why.join("; ")}.`].filter(Boolean).join(" ") }));
      return { lead: l, sent: false, skipped: true, why };
    }
  } else if (!skipReplyCheck) {
    // Stop the follow-up if they answered or the first email bounced.
    const dom = domainOf(email), since = gmailDay(addDays(l.sent_at || today, -1));
    const rep = await bridge({ action: "search", q: `in:anywhere (from:${email}${dom ? ` OR from:${dom}` : ""}) after:${since}`, max: 1 });
    if (rep.threads?.length) {
      // Same reading as the scan: sign-ups go on the list, "no" stops for good, anything else is Sejal's.
      const r = await outreachScan({ bridge, trigger: "followup" });
      l = await getLead(db, id);
      if (["sent", "followed_up"].includes(l.stage)) return outreachSend({ bridge, id, skipReplyCheck: true });
      return { lead: l, sent: false, skipped: true, why: [r.list.includes(l.name) ? "they asked to join the mailing list: added to it" : r.no.includes(l.name) ? "they said no thanks: won't write again" : "they replied: answer them in Gmail"] };
    }
    const bounce = await bridge({ action: "search", q: `in:anywhere from:(mailer-daemon OR postmaster) "${email}" after:${since}`, max: 5 });
    if ((bounce.threads || []).some(t => (t.messages || []).some(isHardBounce))) {
      l = await saveLead(db, logged(l, "bounced", "email", { stage: "bounced", next_followup: null }));
      return { lead: l, sent: false, skipped: true, why: ["the first email bounced"] };
    }
  }

  const subject = first ? l.draft?.subject : `Re: ${l.draft?.subject || ""}`;
  const original = String(l.draft?.body || "").split("\n").map(s => `> ${s}`).join("\n");
  // The first follow-up can carry a link to this week's trade catalogue (Sir, 19 Dec 2026), English leads only.
  const cat = !first && !(l.followups_sent || 0) && (l.language || "en") === "en" && (await autoSettings(db)).catalogueLink
    ? `\n\n${CATALOGUE_LINE(await (await import("./mailStats.js")).catalogueUrl(email))}` : "";
  const fuBody = cat ? fu.body.replace(/\n\nSejal\s*$/, `${cat}\n\nSejal`) : fu.body;
  const body = first ? l.draft?.body : `${fuBody}${cat && fuBody === fu.body ? cat : ""}\n\nOn ${l.sent_at}, Sejal wrote:\n${original}`;
  if (!subject || !body) throw new Error(`${l.name} has no draft to send`);
  const r = await bridge({ action: "send", to: email, subject, body, name: "Sejal · Earth Editions" });
  if (!r.ok) throw new Error(r.error || "Gmail didn't send it");
  if (first) l = logged(l, "sent", "email", { stage: "sent", sent_at: today, sent_via: "email", next_followup: addDays(today, 4), followups_sent: 0, thread_id: r.threadId || null });
  else {
    const n = (l.followups_sent || 0) + 1;
    l = logged(l, `followup ${n}`, "email", { stage: "followed_up", followups_sent: n, next_followup: (l.followups || []).length > n ? addDays(today, 6) : null, thread_ids: [...new Set([...(l.thread_ids || []), ...(r.threadId ? [r.threadId] : [])])] });
  }
  return { lead: await saveLead(db, l), sent: true };
}

/* History check without sending, for the page's "Check" button. */
export async function outreachCheck({ bridge, id }) {
  const db = adminClient();
  let l = await getLead(db, id);
  if (l.stage !== "new") return { lead: l, why: [] };
  const why = await knownBefore({ db, bridge, lead: l });
  if (why.length) l = await saveLead(db, logged(l, "skip: known", "", { stage: "skip", next_followup: null, note: [l.note, `Already known: ${why.join("; ")}.`].filter(Boolean).join(" ") }));
  return { lead: l, why };
}

/* A delivery notice that means the address is dead. "Delivery incomplete … Gmail will retry"
   is only a delay: Gmail sends a separate "not delivered" notice if it finally gives up. */
const SOFT_BOUNCE = /delivery incomplete|temporary problem|will (retry|keep trying)|delayed|delivery status notification \(delay\)/i;
function isHardBounce(m) {
  const t = `${m.snippet || ""} ${m.hit || ""}`;
  return /mailer-daemon|postmaster/i.test(m.from || "mailer-daemon") && !SOFT_BOUNCE.test(t);
}

/* Reads Gmail for replies and bounces from every shop we've emailed and acts on them.
   One Gmail search per 15 shops, so a run stays well inside the function's time limit. */
export async function outreachScan({ bridge, trigger = "page" }) {
  const db = adminClient();
  if (trigger === "page") {
    const { data } = await db.from("app_rows").select("data").eq("key", SCAN_KEY).eq("id", "last").maybeSingle();
    if (data?.data?.at && Date.now() - Date.parse(data.data.at) < 10 * 60e3) return { skipped: "ran in the last 10 minutes", last: data.data };
  }
  const leads = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("app_rows").select("data").eq("key", KEY).eq("deleted", false).in("data->>stage", ["sent", "followed_up"]).range(from, from + 999);
    if (error) throw new Error(error.message);
    leads.push(...data.map(r => r.data)); if (data.length < 1000) break;
  }
  const open = leads.filter(l => l.sent_via === "email" && OK_EMAIL.test(String(l.email || "")));
  const out = { at: new Date().toISOString(), trigger, checked: open.length, list: [], no: [], replied: [], bounced: [], auto: [], errors: [] };
  const today = istDay();
  const act = async (l, kind, words) => {
    if (kind === "list") {
      // Our own Gmail list (mail-contacts-v1) is where trade emails go.
      const tags = ["trade-prospect", "wholesale-outreach", `country-${String(l.country || "").toLowerCase()}`];
      try {
        const { syncContact } = await import("./mailList.js");
        await syncContact({ email: l.email, firstName: "", addTags: tags, subscribe: true, source: "outreach",
          consent: { list: "trade-updates", at: new Date().toISOString(), how: "replied to a wholesale outreach email asking to be added", words: words.slice(0, 200) } }, db);
      } catch (e) { out.errors.push(`${l.name}: mailing list ${e.message}`); kind = "reply"; }
      if (kind === "list") {
        await saveLead(db, logged(l, "signed up (auto)", "email", { stage: "list", on_list: true, wants_list: true, replied_at: today, next_followup: null, reply_text: words.slice(0, 300) })); out.list.push(l.name); return;
      }
    }
    if (kind === "auto") {
      if (!(l.history || []).some(h => h.what === "auto-reply")) { await saveLead(db, logged(l, "auto-reply", "email", { auto_reply: words.slice(0, 200) })); out.auto.push(l.name); }
      return;
    }
    if (kind === "no") { await saveLead(db, logged(l, "said no (auto)", "email", { stage: "no", replied_at: today, next_followup: null, reply_text: words.slice(0, 300) })); out.no.push(l.name); return; }
    if (kind === "bounced") { await saveLead(db, logged(l, "bounced (auto)", "email", { stage: "bounced", next_followup: null })); out.bounced.push(l.name); return; }
    await saveLead(db, logged(l, "replied (auto)", "email", { stage: "replied", replied_at: today, next_followup: null, reply_text: words.slice(0, 300) })); out.replied.push(l.name);
  };
  const done = new Set();
  for (let i = 0; i < open.length; i += 15) {
    const chunk = open.slice(i, i + 15);
    const since = gmailDay(addDays(chunk.reduce((m, l) => (l.sent_at && l.sent_at < m ? l.sent_at : m), today), -1));
    const who = chunk.flatMap(l => [l.email.toLowerCase(), ...(domainOf(l.email) ? [domainOf(l.email)] : []), ...(l.also_emails || [])]);
    try {
      const res = await bridge({ action: "search", q: `in:anywhere (${who.map(w => `from:${w}`).join(" OR ")}) after:${since}`, max: 30 });
      // Every message from each shop, then the strongest meaning wins (a real answer beats an auto-reply).
      const got = new Map();
      for (const t of res.threads || []) for (const m of t.messages || []) {
        const from = String(m.from || "").toLowerCase();
        const l = chunk.find(x => from.includes(x.email.toLowerCase()) || (domainOf(x.email) && from.includes(`@${domainOf(x.email)}`)) || (x.also_emails || []).some(a => from.includes(a)));
        if (!l || (l.sent_at && m.date && m.date.slice(0, 10) < l.sent_at)) continue;
        const kind = readReply(m.snippet), rank = { no: 4, list: 3, reply: 2, auto: 1 }[kind];
        if (!got.has(l.id) || rank > got.get(l.id).rank) got.set(l.id, { l, kind, rank, words: ownWords(m.snippet) });
      }
      // An auto-reply from the shop address doesn't settle it: the owner may answer from another address.
      for (const { l, kind, words } of got.values()) { if (kind !== "auto") done.add(l.id); await act(l, kind, words); }
    } catch (e) { out.errors.push(e.message); }
  }
  // Replies from a different address (the owner's own Gmail instead of the shop address we wrote to,
  // like キラリ石 on 26 Nov): find them by our subject line and match the Gmail thread we sent.
  const rest = open.filter(l => !done.has(l.id) && l.draft?.subject);
  const bySubject = new Map();
  for (const l of rest) bySubject.set(l.draft.subject, [...(bySubject.get(l.draft.subject) || []), l]);
  // Gmail's phrase search is unreliable on the Japanese/Chinese subjects (full-width brackets), so
  // search broadly on words every one of our subjects has, then keep only threads we sent.
  if (rest.length) {
    const oldest = rest.reduce((m, l) => (l.sent_at && l.sent_at < m ? l.sent_at : m), today);
    const since = gmailDay([addDays(oldest, -1), addDays(today, -30)].sort().pop());
    const got = new Map();
    for (const q of [`in:anywhere -in:trash -from:me after:${since} subject:"Earth Editions"`, `in:anywhere -in:trash -from:me after:${since} subject:(workshop India)`, `in:anywhere -in:trash -from:me after:${since} subject:(kilo India)`]) {
      try {
        const res = await bridge({ action: "search", q, max: 30 });
        for (const t of res.threads || []) {
          const subj = String(t.subject || "").replace(/^((re|fwd?|aw|sv)\s*:\s*)+/gi, "").trim();
          const same = bySubject.get(subj) || [];
          // Our own thread, or the only shop that got this exact subject.
          const l = rest.find(x => x.thread_id === t.id || (x.thread_ids || []).includes(t.id)) || (same.length === 1 ? same[0] : null);
          if (!l || done.has(l.id)) continue;
          for (const m of t.messages || []) {
            const from = String(m.from || "").toLowerCase();
            if (/eartheditions\.co|nikhilgems|mailer-daemon|postmaster/.test(from) || (l.sent_at && m.date && m.date.slice(0, 10) < l.sent_at)) continue;
            const kind = readReply(m.snippet), rank = { no: 4, list: 3, reply: 2, auto: 1 }[kind];
            if (!got.has(l.id) || rank > got.get(l.id).rank) got.set(l.id, { l, kind, rank, words: ownWords(m.snippet), from: m.from });
          }
        }
      } catch (e) { out.errors.push(`thread search: ${e.message}`); }
    }
    for (const { l, kind, words, from } of got.values()) {
      if (kind === "auto") continue;   // the shop address's auto-reply was already handled above
      done.add(l.id);
      const addr = (String(from).match(/[^\s<>"]+@[^\s<>"]+/) || [""])[0].toLowerCase();
      // Remember the address they actually write from, so the next sweep finds them directly.
      const lx = addr && addr !== String(l.email).toLowerCase() ? { ...l, reply_email: addr, also_emails: [...new Set([...(l.also_emails || []), addr])] } : l;
      await act(lx, kind, words);
    }
  }
  // Bounces: delivery-failure notices that name one of the addresses.
  const left = open.filter(l => !done.has(l.id));
  if (left.length) try {
    const since = gmailDay(addDays(left.reduce((m, l) => (l.sent_at && l.sent_at < m ? l.sent_at : m), today), -1));
    const res = await bridge({ action: "search", q: `in:anywhere from:(mailer-daemon OR postmaster) after:${since}`, max: 30, find: left.map(l => l.email).join("|") });
    for (const t of res.threads || []) for (const m of t.messages || []) {
      if (!isHardBounce(m)) continue;
      const l = left.find(x => !done.has(x.id) && String(m.hit || "").toLowerCase().includes(x.email.toLowerCase()));
      if (l) { done.add(l.id); await act(l, "bounced", ""); }
    }
  } catch (e) { out.errors.push(`bounces: ${e.message}`); }
  await db.rpc("app_rows_upsert", { p_key: SCAN_KEY, p_item: { id: "last", ...out }, p_prepend: false });
  return out;
}

export const outreachCounts = async () => ({ ...(await sentToday(adminClient())), cap: CAP });

/* ── Autopilot ─────────────────────────────────────────────────────────────
   Sends the day's outreach from the server, so nobody has to keep the page open
   (Sir, 26 Nov 2026). It rides on the weekly email's pg_cron job, which calls
   api/mail "weekly_tick" every 15 minutes (supabase/migrations/…weekly_new_pieces_cron.sql);
   api/mail runs this right after the weekly tick.
   Each run: due follow-ups first, then new shops (Japan/Taiwan first until the
   Tokyo Mineral Show ends, then tier and score), a few per run, a short pause
   between emails. Same limits and checks as sending by hand (outreachSend):
   20 new shops and 60 emails a day, and the "already known" check.
   Only on weekdays, 9:00–17:00 in the shop's own country, so emails arrive in
   working hours. Settings: app_rows "outreach-auto-v1" id "settings". */
const AUTO_KEY = "outreach-auto-v1";
const AUTO_DEFAULTS = { on: true, perRun: 5, gapSec: 25, from: 9, to: 17, catalogueLink: false };
// What the first follow-up adds when catalogueLink is on.
export const CATALOGUE_LINE = url => `Here's the catalogue we sent our trade buyers this week, with prices: ${url}\nIf you'd like it every week, just reply "sign me up".`;
// Rough UTC offsets (standard time; DST shifts the window by an hour, which is fine).
export const TZ = { JP: 9, TW: 8, KR: 9, HK: 8, SG: 8, MY: 8, PH: 8, TH: 7, ID: 7, CN: 8, AU: 10, NZ: 12, IN: 5.5, AE: 4, IL: 2, ZA: 2,
  GB: 0, IE: 0, PT: 0, IS: 0, FR: 1, IT: 1, ES: 1, BE: 1, NL: 1, LU: 1, CH: 1, SE: 1, DK: 1, NO: 1, PL: 1, CZ: 1, SK: 1, HU: 1, SI: 1, HR: 1, MT: 1,
  FI: 2, GR: 2, EE: 2, LV: 2, LT: 2, RO: 2, BG: 2, CY: 2, US: -6, CA: -5, MX: -6, BR: -3, AR: -3, CL: -4 };
const SHOW_UNTIL = "2026-12-14";
export function inWorkHours(country, now = Date.now(), s = AUTO_DEFAULTS) {
  const d = new Date(now + (TZ[country] ?? 0) * 36e5), h = d.getUTCHours() + d.getUTCMinutes() / 60, dow = d.getUTCDay();
  return dow >= 1 && dow <= 5 && h >= s.from && h < s.to;
}
export async function autoSettings(db = adminClient()) {
  const { data } = await db.from("app_rows").select("data").eq("key", AUTO_KEY).eq("id", "settings").eq("deleted", false).maybeSingle();
  return { ...AUTO_DEFAULTS, ...(data?.data || {}) };
}
export async function setAutoSettings(patch, by = "") {
  const db = adminClient(), cur = await autoSettings(db);
  const next = { ...cur, id: "settings", updated_at: new Date().toISOString(), updated_by: by };
  if (typeof patch.on === "boolean") next.on = patch.on;
  if (Number.isFinite(+patch.perRun)) next.perRun = Math.min(6, Math.max(1, Math.round(+patch.perRun)));
  const { error } = await db.rpc("app_rows_upsert", { p_key: AUTO_KEY, p_item: next, p_prepend: false });
  if (error) throw new Error(error.message);
  return next;
}
export async function autoStatus() {
  const db = adminClient();
  const [settings, last, counts] = await Promise.all([autoSettings(db),
    db.from("app_rows").select("data").eq("key", AUTO_KEY).eq("id", "last").maybeSingle().then(r => r.data?.data || null), sentToday(db)]);
  return { settings, last, counts: { ...counts, cap: CAP } };
}
// Who goes next: follow-ups due, then new shops, each only inside its own working hours.
export function queue(leads, today, now, s) {
  const due = l => ["sent", "followed_up"].includes(l.stage) && l.sent_via === "email" && l.next_followup && l.next_followup <= today && (l.followups || [])[l.followups_sent || 0];
  const ok = l => OK_EMAIL.test(String(l.email || "").trim()) && !NO_COLD_EMAIL.has(l.country) && !l.auto_hold && !l.recheck && inWorkHours(l.country, now, s);
  const show = l => today <= SHOW_UNTIL && ["JP", "TW"].includes(l.country) ? 0 : 1;
  const fu = leads.filter(l => due(l) && ok(l)).sort((a, b) => String(a.next_followup).localeCompare(String(b.next_followup)));
  const fresh = leads.filter(l => l.stage === "new" && ok(l))
    .sort((a, b) => show(a) - show(b) || (a.tier || "C").localeCompare(b.tier || "C") || (b.score || 0) - (a.score || 0));
  return { fu, fresh };
}
export async function outreachTick({ bridge, budgetMs = 200_000 }) {
  const t0 = Date.now(), db = adminClient(), s = await autoSettings(db);
  if (!s.on) return { off: true };
  // One run at a time: a run that's still going (or died less than 6 minutes ago) wins.
  const { data: lk } = await db.from("app_rows").select("data").eq("key", AUTO_KEY).eq("id", "lock").maybeSingle();
  if (lk?.data?.until && Date.parse(lk.data.until) > t0) return { busy: true };
  await db.rpc("app_rows_upsert", { p_key: AUTO_KEY, p_item: { id: "lock", until: new Date(t0 + 6 * 60e3).toISOString() }, p_prepend: false });
  const today = istDay(), out = { at: new Date(t0).toISOString(), sent: [], skipped: [], errors: [], waiting: 0 };
  try {
    // Replies, sign-ups, "no thanks" and bounces first, so nobody who answered gets a follow-up.
    const { data: sc } = await db.from("app_rows").select("data").eq("key", SCAN_KEY).eq("id", "last").maybeSingle();
    if (!sc?.data?.at || t0 - Date.parse(sc.data.at) > 30 * 60e3) {
      try { const r = await outreachScan({ bridge, trigger: "auto" }); out.sweep = { checked: r.checked, list: r.list, no: r.no, replied: r.replied, bounced: r.bounced, errors: r.errors }; }
      catch (e) { out.errors.push(`reply sweep: ${e.message}`); }
    }
    const leads = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from("app_rows").select("data").eq("key", KEY).eq("deleted", false).in("data->>stage", ["new", "sent", "followed_up"]).range(from, from + 999);
      if (error) throw new Error(error.message);
      leads.push(...data.map(r => r.data)); if (data.length < 1000) break;
    }
    const { fu, fresh } = queue(leads, today, t0, s);
    let used = await sentToday(db);
    out.waiting = fu.length + fresh.length;
    const picks = [...fu, ...fresh];
    let n = 0;
    for (const l of picks) {
      if (n >= s.perRun || Date.now() - t0 > budgetMs - 40_000) break;
      const first = l.stage === "new";
      if (used.total >= CAP.total) { out.capped = "total"; break; }
      if (first && used.first >= CAP.first) { if (fu.length) continue; out.capped = "new"; break; }
      if (n > 0) await new Promise(r => setTimeout(r, (s.gapSec + Math.random() * 15) * 1000));
      try {
        const r = await outreachSend({ bridge, id: l.id });
        if (r.sent) { n++; out.sent.push(`${first ? "" : "follow-up: "}${l.name}`); used = { first: used.first + (first ? 1 : 0), total: used.total + 1 }; }
        else out.skipped.push(`${l.name}: ${(r.why || []).join("; ")}`);
      } catch (e) {
        out.errors.push(`${l.name}: ${e.message}`);
        // Twice failed: hold it for Sejal rather than retrying every 15 minutes.
        const cur = await getLead(db, l.id).catch(() => null);
        if (cur) { const k = (cur.auto_errors || 0) + 1; await saveLead(db, logged(cur, `auto send failed: ${e.message.slice(0, 80)}`, "", { auto_errors: k, auto_hold: k >= 2 })); }
      }
    }
    out.counts = used;
  } catch (e) { out.errors.push(e.message); }
  finally {
    await db.rpc("app_rows_upsert", { p_key: AUTO_KEY, p_item: { id: "lock", until: null }, p_prepend: false });
    // Keep the last run that did something, plus the time of the latest check.
    const { data: prev } = await db.from("app_rows").select("data").eq("key", AUTO_KEY).eq("id", "last").maybeSingle();
    const p = prev?.data || {};
    const swept = out.sweep && (out.sweep.list.length + out.sweep.no.length + out.sweep.replied.length + out.sweep.bounced.length);
    const keep = out.sent.length || out.skipped.length || out.errors.length || swept ? out : { ...p, waiting: out.waiting, capped: out.capped };
    // Everything the autopilot sent today, for the page.
    const todayLog = [...(p.day === today ? p.today || [] : []), ...out.sent.map(x => ({ at: out.at, what: x }))].slice(-80);
    await db.rpc("app_rows_upsert", { p_key: AUTO_KEY, p_item: { ...keep, id: "last", checked_at: out.at, day: today, today: todayLog }, p_prepend: false });
  }
  return out;
}

/* "Add to mailing list" on the Outreach page. */
export async function outreachJoinList({ id, by = "" }) {
  const db = adminClient();
  const l = await getLead(db, id);
  if (!OK_EMAIL.test(String(l.email || ""))) throw new Error(`${l.name} has no email address`);
  const tags = ["trade-prospect", "wholesale-outreach", `country-${String(l.country || "").toLowerCase()}`];
  const { syncContact } = await import("./mailList.js");
  await syncContact({ email: l.email, addTags: tags, subscribe: true, source: "outreach",
    consent: { list: "trade-updates", at: new Date().toISOString(), how: `asked to join, added from the Outreach page${by ? ` by ${by}` : ""}`, words: String(l.reply_text || "").slice(0, 200) } }, db);
  return { lead: await saveLead(db, logged(l, "added to mailing list", "gmail list", { stage: "list", on_list: true, next_followup: null })) };
}

/* Daily outreach note to Sir on Telegram (same bot and chat as Raj), once per IST day from 09:00.
   Replies still waiting for an answer come first, then what happened yesterday. Runs from the
   15-minute weekly_tick, so nobody has to open the ERP or Gmail to find out. */
const DIGEST_HOUR_IST = 9;
export async function outreachDigest({ force = false, dry = false } = {}) {
  const db = adminClient(), now = Date.now(), today = istDay();
  const hourIst = new Date(now + 5.5 * 36e5).getUTCHours();
  const { data: dg } = await db.from("app_rows").select("data").eq("key", AUTO_KEY).eq("id", "digest").maybeSingle();
  if (!force && (hourIst < DIGEST_HOUR_IST || dg?.data?.day === today)) return { skipped: true };
  const leads = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("app_rows").select("data").eq("key", KEY).eq("deleted", false).range(from, from + 999);
    if (error) throw new Error(error.message);
    leads.push(...data.map(r => r.data)); if (data.length < 1000) break;
  }
  const y = addDays(today, -1);
  const on = (l, test) => (l.history || []).some(h => h.day === y && test(String(h.what || "")));
  const who = l => `${l.name}${l.country ? ` (${l.country})` : ""}`;
  const daysAgo = d => { const n = Math.round((Date.parse(today) - Date.parse(d)) / 864e5); return n <= 0 ? "today" : n === 1 ? "1 day ago" : `${n} days ago`; };
  const waiting = leads.filter(l => l.stage === "replied").sort((a, b) => String(a.replied_at).localeCompare(String(b.replied_at)));
  const fresh = leads.filter(l => on(l, w => w === "sent")), fu = leads.filter(l => on(l, w => /^followup/.test(w)));
  const signed = leads.filter(l => on(l, w => /^signed up/.test(w))), no = leads.filter(l => on(l, w => /^said no/.test(w)));
  const bounced = leads.filter(l => on(l, w => /^bounced/.test(w)));
  const held = leads.filter(l => l.auto_hold && ["new", "sent", "followed_up"].includes(l.stage));
  const queued = leads.filter(l => l.stage === "new").length;
  const byCountry = arr => Object.entries(arr.reduce((m, l) => (m[l.country || "?"] = (m[l.country || "?"] || 0) + 1, m), {})).sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} ${n}`).join(", ");
  const L = [`📬 Cold outreach — ${y}`, ""];
  if (waiting.length) {
    L.push(`✍️ ${waiting.length} repl${waiting.length === 1 ? "y needs" : "ies need"} an answer from Sejal:`);
    for (const l of waiting) L.push(`• ${who(l)}, ${daysAgo(l.replied_at)} <${l.reply_email || l.email}>\n  "${String(l.reply_text || "").replace(/\s+/g, " ").slice(0, 180)}"`);
    L.push("");
  } else L.push("✍️ No replies waiting for an answer.", "");
  L.push(`Sent yesterday: ${fresh.length} new${fresh.length ? ` (${byCountry(fresh)})` : ""}, ${fu.length} follow-up${fu.length === 1 ? "" : "s"}`);
  if (signed.length) L.push(`➕ Joined the mailing list: ${signed.map(who).join(", ")}`);
  if (no.length) L.push(`🚫 Said no thanks (won't email again): ${no.map(who).join(", ")}`);
  if (bounced.length) L.push(`↩️ Bounced (bad address, stopped): ${bounced.map(l => `${who(l)} <${l.email}>`).join(", ")}`);
  if (held.length) L.push(`⚠️ Send failed twice, held: ${held.map(who).join(", ")}`);
  L.push(`Queue: ${queued} shops not yet emailed.`);
  // Shops the server's lead finder added (lib/leadFinder.js), yesterday by IST day.
  const found = leads.filter(l => l.found_by === "server" && String(l.created_at || "") >= new Date(Date.now() - 24 * 36e5).toISOString()).length;
  L.push(`New shops found in the last 24 h: ${found}.`);
  const text = L.join("\n");
  if (dry) return { text };
  const { sirTelegram } = await import("./girton.js");
  const r = await sirTelegram(text, db);
  if (r.sent) await db.rpc("app_rows_upsert", { p_key: AUTO_KEY, p_item: { id: "digest", day: today, at: new Date(now).toISOString() }, p_prepend: false });
  return { ...r, text };
}
