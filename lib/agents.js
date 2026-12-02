/* Raj's morning briefing, Alex's Monday review and Soniya's Monday work, run on the
   server (pg_cron → /api/listing-manager action agent_run), so they happen even when
   the Mac is asleep. Until 2 Dec 2026 these ran as Claude Code scheduled tasks on the
   Mac (scripts/raj, scripts/alex, scripts/soniya); those scripts still work by hand.

   Each run: gather the same inputs the Mac's *-read.mjs scripts print, give them with
   the agent's standing instructions (the same .md files, bundled with the function) to
   one Claude call through aiFetch (metered by Girton), and write what comes back the
   way the *-push.mjs scripts do. One Telegram to Sir per run, from the ERP's bot.

   `dry: true` does everything except the writes and the Telegram, and returns the
   output. Every run leaves a row in app_rows "agent-runs-v1" (id <agent>-<IST day>),
   which also stops a second run on the same day. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { aiFetch } from "./ai-meter.js";
import { readRows, upsertRow } from "./app-rows.js";
import { rajSnapshot, RAJ } from "./raj.js";
import { sirTelegram } from "./girton.js";

export const RUNS_KEY = "agent-runs-v1";
const MODEL = "claude-opus-5-5";
const IST = 5.5 * 3600e3;
const istDay = (ms = Date.now()) => new Date(ms + IST).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const slug = (p, t, n = 10) => `${p}-${createHash("sha1").update(`${p}|${String(t).toLowerCase().trim()}`).digest("hex").slice(0, n)}`;
const doc = p => { try { return readFileSync(join(process.cwd(), p), "utf8"); } catch { return `(${p} could not be read on the server)`; } };

async function row(sb, key, id) {
  const { data } = await sb.from("app_rows").select("data").eq("key", key).eq("id", id).eq("deleted", false).maybeSingle();
  return data?.data || null;
}
async function appData(sb, key) {
  const { data } = await sb.from("app_data").select("value").eq("key", key).maybeSingle();
  return data?.value ?? null;
}

/* ── the AI call ─────────────────────────────────────────────────────────────
   Claude first. If Anthropic refuses for billing (no credit) or no key is set, the
   same prompt goes to OpenAI (the key the rest of the ERP uses), so the job still runs;
   the run row records which model wrote it. */
const parseJson = (text, who) => { const m = String(text || "").match(/\{[\s\S]*\}/); if (!m) throw new Error(`${who}'s reply had no JSON`); return JSON.parse(m[0]); };
const billingError = msg => /credit balance|billing|payment|quota/i.test(msg || "");

async function claude(args) {
  try { return await anthropicCall(args); }
  catch (e) {
    if (!(e.billing || e.noKey) || !(process.env.OPENAI_KEY || process.env.OPENAI_API_KEY)) throw e;
    const r = await openaiCall(args);
    return { ...r, fallback_reason: e.message.slice(0, 160) };
  }
}

async function openaiCall({ system, input, feature, maxTokens = 16000 }) {
  const model = process.env.AGENTS_OPENAI_MODEL || "gpt-5.5";
  const r = await aiFetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_KEY || process.env.OPENAI_API_KEY}` },
    body: JSON.stringify({ model, max_completion_tokens: maxTokens + 8000, reasoning_effort: "low", response_format: { type: "json_object" },
      messages: [{ role: "system", content: system }, { role: "user", content: input }] }),
    signal: AbortSignal.timeout(250_000),
  }, feature);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`OpenAI: ${d?.error?.message || r.status}`);
  const c = d.choices?.[0];
  if (c?.finish_reason === "length") throw new Error("OpenAI ran out of output room");
  return { out: parseJson(c?.message?.content, "OpenAI"), usage: d.usage, model: d.model || model };
}

async function anthropicCall({ system, input, feature, effort = "medium", maxTokens = 16000 }) {
  const key = process.env.ANTHROPIC_KEY;
  if (!key) throw Object.assign(new Error("ANTHROPIC_KEY is not set in Vercel"), { noKey: true });
  const r = await aiFetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01", "anthropic-beta": "server-side-fallback-2026-07-01" },
    body: JSON.stringify({
      model: MODEL, max_tokens: maxTokens, system, fallbacks: "default",
      thinking: { type: "adaptive" }, output_config: { effort },
      messages: [{ role: "user", content: input }],
    }),
    signal: AbortSignal.timeout(250_000),
  }, feature);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const msg = `Claude: ${d?.error?.message || r.status}`; throw Object.assign(new Error(msg), { billing: billingError(msg) }); }
  if (d.stop_reason === "refusal") throw new Error(`Claude declined (${d.stop_details?.category || "no category"})`);
  if (d.stop_reason === "max_tokens") throw new Error("Claude ran out of output room");
  const text = (d.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  return { out: parseJson(text, "Claude"), usage: d.usage, model: d.model };
}

const SERVER_NOTE = `You are running on the ERP's server as a scheduled job, not on Sir's Mac. You cannot run commands, open files, browse or search the web.
Wherever your instructions say to run a read script, the data it would print is in the user message. Wherever they say to run a push script or send a Telegram, put that content in the JSON you return instead; the server writes it exactly as the push script would.
Reply with ONE JSON object and nothing else (no prose, no code fences).`;

/* ── Gmail (team@ bridge), read-only, for Raj's inbox section ─────────────── */
async function bridgeSearch(q, max = 25) {
  const url = process.env.GMAIL_BRIDGE_URL, secret = process.env.GMAIL_BRIDGE_SECRET;
  if (!url || !secret) return { error: "Gmail bridge not configured" };
  try {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "search", q, max, secret }), redirect: "follow", signal: AbortSignal.timeout(45_000) });
    const d = await r.json().catch(() => null);
    if (!r.ok || !d || d.error) return { error: d?.error || `bridge ${r.status}` };
    return { threads: (d.threads || []).map(t => ({ subject: t.subject, messages: (t.messages || []).slice(-2).map(m => ({ from: m.from, date: m.date, snippet: String(m.snippet || "").slice(0, 240) })) })) };
  } catch (e) { return { error: e.message || String(e) }; }
}

/* ── Raj: morning briefing ───────────────────────────────────────────────── */
export async function rajInput(sb, base, today) {
  let snap = await row(sb, RAJ.snapshots, today);
  if (!snap) { await rajSnapshot({ sb, base }); snap = await row(sb, RAJ.snapshots, today); }
  if (!snap) throw new Error("no snapshot for today");
  const { etsy_views, ...lean } = snap;
  const notes = await readRows(sb, RAJ.notes);
  const shortNote = n => ({ id: n.id, kind: n.kind, title: n.title, status: n.status, due: n.due || undefined, channel: n.channel || undefined, updated: (n.updated_at || n.created_at || "").slice(0, 10) });
  const history = [];
  for (let i = 1; i <= 7; i++) {
    const s = await row(sb, RAJ.snapshots, addDays(today, -i));
    if (s) history.push({ day: s.day, orders: s.sales?.total?.orders, revenue_inr_est: s.sales?.total?.revenue_inr_est,
      etsy_new_favs: (s.etsy?.etsy?.favs_yesterday ?? 0) + (s.etsy?.etsy_ee?.favs_yesterday ?? 0), site_visitors: s.site?.day?.visitors });
  }
  const gmail = await bridgeSearch("newer_than:1d -category:promotions -category:social -category:forums", 30);
  return {
    today, snapshot: lean, last_7_days: history,
    open_followups: notes.filter(n => n.kind === "followup" && n.status !== "done").map(shortNote),
    notes_last_3_days: notes.filter(n => (n.updated_at || n.created_at || "") >= addDays(today, -3) && n.kind !== "followup").map(shortNote),
    lessons: notes.filter(n => n.kind === "lesson").slice(0, 30).map(n => ({ title: n.title, body: n.body })),
    ad_desk_notes_open: notes.filter(n => /^ad desk:/i.test(n.title || "") && n.status !== "done").map(n => ({ id: n.id, title: n.title, body: n.body })),
    gmail_last_24h: { account: "team@eartheditions.co (the ERP's Gmail bridge; other inboxes are not visible to the server)", ...gmail },
  };
}

const RAJ_OUT = `Return: { "headline": "...", "narrative_md": "...", "highlights": ["3–6 short strings"], "telegram": "plain text, 8 lines or fewer, starting 'Good morning, Sir.'",
  "notes": [ { "id"?: "reuse to update", "kind": "followup|problem|solution|decision|experiment|knowledge|lesson", "title": "...", "body": "...", "channel"?: "...", "due"?: "YYYY-MM-DD", "status"?: "done" } ] }
Follow the "Morning briefing" section only (steps 2–6). Step 1 is done: the data is below. For step 2, use gmail_last_24h (only that one inbox is visible; say so in one line in the Customers & inbox section). Notes: one experiment per recommendation, follow-ups for inbox items needing action, and answers to open "Ad desk:" notes (same title prefix).`;

async function rajBriefing({ sb, base, dry }) {
  const today = istDay();
  const have = await row(sb, RAJ.briefings, today);
  if (have?.generated_by === "claude" && !dry) return { skipped: "today's briefing is already written" };
  const input = await rajInput(sb, base, today);
  const { out, usage, model, fallback_reason } = await claude({
    system: `${doc("scripts/raj/RAJ.md")}\n\n---\n${SERVER_NOTE}\n${RAJ_OUT}`,
    input: `Today (IST) is ${today}. Data from raj-read.mjs:\n${JSON.stringify(input)}`,
    feature: "agent:raj-briefing", effort: "medium",
  });
  if (!out.narrative_md) throw new Error("briefing came back without narrative_md");
  const now = new Date().toISOString();
  const item = { id: today, day: input.snapshot.day || null, at: now, generated_by: "claude", via: "server",
    headline: String(out.headline || "").slice(0, 200), narrative_md: String(out.narrative_md), highlights: Array.isArray(out.highlights) ? out.highlights.slice(0, 12) : [], snapshot_id: today };
  if (dry) return { dry: true, usage, model, fallback_reason, briefing: item, telegram: out.telegram, notes: out.notes };
  await upsertRow(sb, RAJ.briefings, item, true);
  const notes = await pushNotes(sb, RAJ.notes, out.notes, ["followup", "problem", "solution", "decision", "experiment", "knowledge", "lesson"], ["followup"]);
  const tg = out.telegram ? await sirTelegram(String(out.telegram), sb) : { skipped: "no telegram" };
  return { usage, model, fallback_reason, briefing: today, headline: item.headline, notes, telegram: tg };
}

/* Notes, the way raj-push / soniya-push / alex-push write them. */
async function pushNotes(sb, key, list, kinds, openKinds) {
  const done = [], now = new Date().toISOString();
  for (const n of Array.isArray(list) ? list : []) {
    if (!n?.title || !kinds.includes(n.kind)) { done.push({ skipped: n?.title || "(no title)" }); continue; }
    const id = n.id || slug(n.kind, n.title, key === RAJ.notes ? 12 : 10);
    const was = await row(sb, key, id);
    const item = { ...(was || {}), ...n, id, status: n.status || was?.status || (openKinds.includes(n.kind) ? "open" : "noted"),
      created_at: was?.created_at || now, updated_at: now, ...(n.status === "done" && was?.status !== "done" ? { done_at: now } : {}) };
    await upsertRow(sb, key, item, key === RAJ.notes ? true : !was);
    done.push({ id, kind: item.kind, title: item.title, updated: !!was });
  }
  return done;
}

/* ── Soniya: Monday creative work ────────────────────────────────────────── */
const SK = { work: "soniya-work-v1", notes: "soniya-notes-v1", brand: "soniya-brand-v1" };
const WORK_TYPES = ["campaign", "post", "carousel", "reel", "collection", "naming", "photo"];

/* The ERP's stored token first, then Vercel's SHOPIFY_ATY_TOKEN if that one is refused. */
async function shopifyAll(sb, path, field, pages) {
  const v = await appData(sb, "ng-shopify-creds-v1");
  const store = v?.store || process.env.SHOPIFY_ATY_STORE || "7b7b96-29.myshopify.com";
  const tokens = [...new Set([v?.token, process.env.SHOPIFY_ATY_TOKEN].filter(Boolean))];
  if (!tokens.length) throw new Error("no Atyahara Shopify token");
  let token = tokens[0], tried = 0;
  const out = [];
  let url = `https://${store}/admin/api/2025-01/${path}`;
  for (let i = 0; url && i < pages; i++) {
    const r = await fetch(url, { headers: { "X-Shopify-Access-Token": token }, signal: AbortSignal.timeout(30_000) });
    if (r.status === 401 && ++tried < tokens.length) { token = tokens[tried]; i--; continue; }
    if (!r.ok) throw new Error(`Shopify ${r.status}${r.status === 401 ? " (token refused: reconnect atyahara.com in the ERP)" : ""}`);
    out.push(...((await r.json())[field] || []));
    const next = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get("link") || "");
    url = next ? next[1] : null;
  }
  return out;
}

export async function soniyaInput(sb, today) {
  const listings = await readRows(sb, "ng-listings-v1");
  const onAty = l => JSON.stringify(l.platforms || "").includes("shopify_aty");
  const price = l => +l.price_shopify_aty || +l.price_store_inr || 0;
  const aty = listings.filter(onAty);
  const groups = {};
  for (const l of aty) {
    const g = groups[l.shape || "Other"] ||= { count: 0, in_stock: 0, materials: {}, prices: [] };
    g.count++; if ((+l.qty || 0) > 0) g.in_stock++;
    g.materials[l.material || "?"] = (g.materials[l.material || "?"] || 0) + 1;
    if (price(l)) g.prices.push(price(l));
  }
  const catalogue = {
    total: aty.length,
    by_shape: Object.fromEntries(Object.entries(groups).sort((a, b) => b[1].count - a[1].count).map(([k, g]) => {
      const p = g.prices.sort((a, b) => a - b);
      return [k, { count: g.count, in_stock: g.in_stock, top_materials: Object.entries(g.materials).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([m, n]) => `${m} (${n})`),
        price_inr: p.length ? { min: p[0], median: p[Math.floor(p.length / 2)], max: p[p.length - 1] } : null }];
    })),
    newest: aty.filter(l => l.created_at).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 25)
      .map(l => ({ id: l.id, title: l.title, shape: l.shape, material: l.material, price_inr: price(l) || null, qty: +l.qty || 0, added: String(l.created_at).slice(0, 10), image: (l.images || [])[0] || null })),
    carvings_and_deities: aty.filter(l => /ganesh|buddha|shiva|lingam|nandi|lakshmi|krishna|hanuman|elephant|carv|idol|murti|deity/i.test(`${l.title} ${l.shape}`)).slice(0, 40)
      .map(l => ({ id: l.id, title: l.title, price_inr: price(l) || null, qty: +l.qty || 0, image: (l.images || [])[0] || null })),
    premium: aty.filter(l => price(l) >= 10000).sort((a, b) => price(b) - price(a)).slice(0, 15).map(l => ({ id: l.id, title: l.title, price_inr: price(l), qty: +l.qty || 0 })),
  };
  catalogue.atyahara_com = await (async () => {
    const out = await shopifyAll(sb, "products.json?status=active&limit=250&fields=id,title,handle,product_type,tags,variants,images,created_at", "products", 8);
    const types = {};
    for (const p of out) (types[p.product_type || "Untyped"] ||= []).push(p);
    const pr = p => Math.min(...(p.variants || []).map(v => +v.price || Infinity));
    const stock = p => (p.variants || []).reduce((t, v) => t + Math.max(0, +v.inventory_quantity || 0), 0);
    return {
      active: out.length,
      by_type: Object.fromEntries(Object.entries(types).sort((a, b) => b[1].length - a[1].length).map(([t, ps]) => {
        const p = ps.map(pr).filter(Number.isFinite).sort((a, b) => a - b);
        return [t, { count: ps.length, price_inr: p.length ? { min: p[0], median: p[Math.floor(p.length / 2)], max: p[p.length - 1] } : null, examples: ps.slice(0, 6).map(x => x.title) }];
      })),
      carvings_and_deities: out.filter(p => /ganesh|buddha|shiva|lingam|nandi|lakshmi|krishna|hanuman|elephant|carv|idol|murti|deity|tortoise|turtle/i.test(`${p.title} ${p.product_type} ${p.tags}`)).slice(0, 60)
        .map(p => ({ title: p.title, url: `https://atyahara.com/products/${p.handle}`, price_inr: pr(p), stock: stock(p), variants: (p.variants || []).length, image: p.images?.[0]?.src || null })),
      newest: out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 20).map(p => ({ title: p.title, url: `https://atyahara.com/products/${p.handle}`, type: p.product_type, price_inr: pr(p), stock: stock(p), added: String(p.created_at).slice(0, 10) })),
    };
  })().catch(e => ({ error: e.message }));

  const snaps = [];
  for (let i = 0; i < 14; i++) { const s = await row(sb, RAJ.snapshots, addDays(today, -i)); if (s) snaps.push(s); }
  const seen = new Set();
  const orders = snaps.flatMap(s => (s.orders_since_last?.orders || []).map(o => ({ day: o.at_ist?.slice(0, 10), number: o.number, channel: o.channel, amount: o.amount, cur: o.cur, items: o.items, source: o.source?.kind, source_detail: o.source?.detail, country: o.country, device: o.device, buyer: o.buyer_history })))
    .filter(o => !seen.has(o.number) && seen.add(o.number));
  const latest = snaps[0] || {};
  const [work, notes, rajNotes, brand] = await Promise.all([readRows(sb, SK.work), readRows(sb, SK.notes), readRows(sb, RAJ.notes), appData(sb, SK.brand)]);
  const open = work.filter(w => ["proposed", "changes"].includes(w.status));
  return {
    today, brand_book: brand,
    my_notes: notes.slice(0, 80).map(n => ({ id: n.id, kind: n.kind, title: n.title, body: n.body, status: n.status, due: n.due })),
    my_work: {
      waiting_for_sir: open.map(w => ({ id: w.id, type: w.type, title: w.title, date: w.date, status: w.status, sir_feedback: w.feedback || null })),
      approved: work.filter(w => w.status === "approved").map(w => ({ id: w.id, type: w.type, title: w.title, date: w.date })),
      recently_closed: work.filter(w => ["published", "declined"].includes(w.status)).slice(0, 15).map(w => ({ id: w.id, type: w.type, title: w.title, status: w.status, sir_feedback: w.feedback || null, result: w.result || null })),
      calendar_next_28_days: work.filter(w => w.date && w.date >= today && w.date <= addDays(today, 28) && w.status !== "declined").sort((a, b) => a.date.localeCompare(b.date)).map(w => ({ date: w.date, id: w.id, type: w.type, title: w.title, status: w.status })),
    },
    // Items marked "changes" in full, so they can be revised under the same id.
    to_revise: work.filter(w => w.status === "changes"),
    raj_marketing_notes: rajNotes.filter(n => ["shopify_aty", "etsy", "store"].includes(n.channel) || /ad|meta|instagram|brand|campaign/i.test(n.title)).slice(0, 30).map(n => ({ kind: n.kind, title: n.title, body: n.body })),
    sales: { month_to_date: latest.sales?.mtd || null, orders_last_14_days: orders, site_yesterday: latest.site?.day || null, etsy_ads_inr: latest.ads?.etsy || null },
    catalogue,
  };
}

const SONIYA_OUT = `Return: { "work": [ work items exactly as SONIYA.md section 5 defines them; reuse an id to revise an item marked "changes" (status "proposed") ],
  "notes": [ { "id"?, "kind": "decision|lesson|knowledge|followup|campaign", "title", "body", "status"?, "due"? } ],
  "brand": { "sections": [ { "id", "title", "body_md" } ] }  ← ONLY if a decision changed the brand book; otherwise omit,
  "telegram": "4–6 lines from Soniya to Sir" }`;

async function soniyaWeekly({ sb, dry }) {
  const today = istDay();
  const input = await soniyaInput(sb, today);
  const { out, usage, model, fallback_reason } = await claude({
    system: `${doc("src/soniya/brief.md")}\n\n---\n${doc("scripts/soniya/SONIYA.md")}\n\n---\n${SERVER_NOTE}\n${SONIYA_OUT}`,
    input: `Today (IST) is ${today}. Data from soniya-read.mjs:\n${JSON.stringify(input)}`,
    feature: "agent:soniya-weekly", effort: "medium", maxTokens: 24000,
  });
  if (dry) return { dry: true, usage, model, fallback_reason, ...out };
  const now = new Date().toISOString(), work = [];
  for (const w of Array.isArray(out.work) ? out.work : []) {
    if (!WORK_TYPES.includes(w.type) || !w.title || !w.concept) { work.push({ skipped: w?.title || "(no title)" }); continue; }
    const id = w.id || slug(w.type, w.title);
    const old = await row(sb, SK.work, id);
    const item = { ...old, ...w, id, status: w.status || old?.status || "proposed", feedback: old?.feedback || null, created_at: old?.created_at || now, updated_at: now, by: "soniya", via: "server" };
    await upsertRow(sb, SK.work, item, !old);
    work.push({ id, title: item.title, status: item.status, updated: !!old });
  }
  const notes = await pushNotes(sb, SK.notes, out.notes, ["decision", "lesson", "knowledge", "followup", "campaign"], ["followup"]);
  let brand = null;
  if (Array.isArray(out.brand?.sections) && out.brand.sections.length) {
    const { error } = await sb.from("app_data").upsert({ key: SK.brand, value: { ...out.brand, updated_at: now } }, { onConflict: "key" });
    brand = error ? { error: error.message } : { sections: out.brand.sections.length };
  }
  const tg = out.telegram ? await sirTelegram(String(out.telegram), sb) : { skipped: "no telegram" };
  return { usage, model, fallback_reason, work, notes, brand, telegram: tg };
}

/* ── Alex: Monday growth review ──────────────────────────────────────────── */
const AK = { opps: "alex-opps-v1", partners: "alex-partners-v1", notes: "alex-notes-v1", reviews: "alex-reviews-v1" };
const REGION = { Maharashtra: "West", Gujarat: "West", Goa: "West", Rajasthan: "North", Karnataka: "South", Telangana: "South", "Andhra Pradesh": "South", "Tamil Nadu": "South", Kerala: "South", Puducherry: "South", Delhi: "North", Haryana: "North", Punjab: "North", "Uttar Pradesh": "North", Uttarakhand: "North", "Himachal Pradesh": "North", Chandigarh: "North", "Jammu and Kashmir": "North", "Madhya Pradesh": "Central", Chhattisgarh: "Central", "West Bengal": "East", Assam: "East", Odisha: "East", Bihar: "East", Jharkhand: "East" };
const METRO = c => { c = (c || "").toLowerCase(); return /mumbai|thane|navi mumbai|mymba/.test(c) ? "Mumbai MMR" : /pune/.test(c) ? "Pune" : /bangal|bengal/.test(c) ? "Bengaluru" : /hyderab|rangareddy|secunderabad/.test(c) ? "Hyderabad" : /chennai/.test(c) ? "Chennai" : /delhi|gurg|noida|ghaziabad|faridabad/.test(c) ? "Delhi NCR" : /ahmedabad/.test(c) ? "Ahmedabad" : /kolkata/.test(c) ? "Kolkata" : "Other"; };
const NA = o => Object.fromEntries((o.note_attributes || []).map(a => [a.name, a.value]));
const SOURCE = o => { const na = NA(o); const l = `${o.landing_site || ""} ${o.referring_site || ""} ${na.landing_page_url || ""} utm_medium=${na.utm_medium || ""} utm_source=${na.utm_source || ""}`; return /utm_medium=paid|utm_source=(fb|facebook|ig)|Facebook_UA|fbclid|paid_soci/i.test(l) ? "Meta ads" : /google/i.test(l) ? "Google" : /instagram/i.test(l) ? "Instagram organic" : /whatsapp|wa\.me/i.test(l) ? "WhatsApp" : o.source_name === "web" ? "Direct" : o.source_name === "shopify_draft_order" ? "Manual order" : "Checkout app (source not recorded)"; };

export async function alexInput(sb, today) {
  let india;
  try {
    const all = await shopifyAll(sb, "orders.json?status=any&limit=250&fields=created_at,total_price,cancelled_at,shipping_address,billing_address,line_items,source_name,referring_site,landing_site,discount_codes,note_attributes", "orders", 20);
    const os = all.filter(o => !o.cancelled_at && +o.total_price > 20 && (o.shipping_address || o.billing_address || {}).country_code === "IN" && !(o.discount_codes || []).some(d => /test/i.test(d.code)))
      .map(o => { const a = o.shipping_address || o.billing_address || {}; return { date: o.created_at.slice(0, 10), amount: +o.total_price, state: a.province || "?", region: REGION[a.province] || "Other", metro: METRO(a.city), source: SOURCE(o), pieces: o.line_items.reduce((s, l) => s + l.quantity, 0), items: o.line_items.map(l => `${l.title}${l.quantity > 1 ? ` x${l.quantity}` : ""}`), discount: (o.discount_codes || []).map(d => d.code).join(",") || null }; });
    const agg = (list, key) => { const t = {}; for (const o of list) { const k = o[key]; (t[k] ||= { orders: 0, revenue_inr: 0, pieces: 0 }); t[k].orders++; t[k].revenue_inr += o.amount; t[k].pieces += o.pieces; } const tot = list.reduce((s, o) => s + o.amount, 0) || 1; return Object.entries(t).sort((a, b) => b[1].revenue_inr - a[1].revenue_inr).map(([k, v]) => ({ [key]: k, ...v, revenue_inr: Math.round(v.revenue_inr), share_pct: Math.round(100 * v.revenue_inr / tot), pieces_per_order: +(v.pieces / v.orders).toFixed(1) })); };
    const products = {}; for (const o of os) for (const it of o.items) { const k = it.replace(/ x\d+$/, "").replace(/\s*-\s*\d.*$/, "").trim(); products[k] = (products[k] || 0) + (+(/ x(\d+)$/.exec(it)?.[1] || 1)); }
    const win = (from, to) => os.filter(o => o.date >= from && o.date <= to);
    const sum = l => Math.round(l.reduce((s, o) => s + o.amount, 0));
    india = {
      scope: "atyahara.com India orders (Shopify), cancelled and test orders removed",
      all_time: { orders: os.length, revenue_inr: sum(os), avg_order_inr: Math.round(sum(os) / Math.max(1, os.length)), multi_piece_orders: os.filter(o => o.pieces > 1).length },
      last_7_days: agg(win(addDays(today, -6), today), "region"),
      last_30_days: { orders: win(addDays(today, -29), today).length, revenue_inr: sum(win(addDays(today, -29), today)) },
      by_region: agg(os, "region"), by_state: agg(os, "state"), by_metro: agg(os, "metro"), by_source: agg(os, "source"),
      by_month: agg(os.map(o => ({ ...o, month: o.date.slice(0, 7) })), "month").sort((a, b) => a.month.localeCompare(b.month)),
      top_products: Object.entries(products).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([title, pieces]) => ({ title, pieces })),
      orders_last_60_days: win(addDays(today, -59), today),
    };
    const od = await appData(sb, "ng-orders-v1");
    const erpCount = new Set((Array.isArray(od) ? od : []).filter(o => o.platform === "shopify_aty").map(o => o.order_number)).size;
    india.erp_sync_check = { shopify_orders_total: all.length, erp_shopify_aty_orders: erpCount, note: erpCount < all.length ? "ERP is missing atyahara.com orders: hand off to Raj" : "in sync" };
  } catch (e) { india = { error: e.message }; }

  const mv = await appData(sb, "alex-moments-v1");
  const moments = (mv?.moments || []).map(m => ({ ...m, days_away: m.date ? Math.round((Date.parse(m.date) - Date.parse(today)) / 864e5) : null }));
  const upcoming = moments.filter(m => m.days_away == null || (m.days_away >= -7 && m.days_away <= 75)).sort((a, b) => (a.days_away ?? 999) - (b.days_away ?? 999));
  const { data: snapRow } = await sb.from("app_rows").select("data").eq("key", RAJ.snapshots).eq("deleted", false).order("id", { ascending: false }).limit(1).maybeSingle();
  const snap = snapRow?.data || {};
  const [rajNotes, soniyaWork, opps, partners, notes, reviews, bp] = await Promise.all([
    readRows(sb, RAJ.notes), readRows(sb, SK.work), readRows(sb, AK.opps), readRows(sb, AK.partners), readRows(sb, AK.notes), readRows(sb, AK.reviews), appData(sb, "alex-blueprint-v1"),
  ]);
  // The ERP's copy of the Growth Blueprint, as text (the claude.ai doc itself isn't reachable from here).
  const blueprint = bp?.html ? String(bp.html).replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim().slice(0, 60000) : null;
  return {
    today,
    scope_note: "Atyahara India only (atyahara.com, B2B gifting, retail). The Etsy shop is a separate export business: ignore it.",
    india,
    growth_blueprint_text: blueprint, blueprint_updated_at: bp?.updated_at || null,
    selling_moments: { upcoming_75_days: upcoming, all: moments },
    meta_ads: { from_raj_snapshot: snap.ads || null, note: "Region/age/gender breakdowns need a CSV export from Ads Manager that Sir approves; ask for it when a decision depends on it." },
    raj: {
      snapshot_date: snap.id || snap.date || null, site: snap.site || null,
      open_followups: rajNotes.filter(n => n.kind === "followup" && n.status !== "done").slice(0, 25).map(n => ({ title: n.title, due: n.due, channel: n.channel })),
      recent_decisions: rajNotes.filter(n => n.kind === "decision").slice(0, 15).map(n => ({ title: n.title, body: n.body })),
    },
    soniya: {
      waiting_for_sir: soniyaWork.filter(w => ["proposed", "changes"].includes(w.status)).map(w => ({ type: w.type, title: w.title, date: w.date })),
      approved: soniyaWork.filter(w => w.status === "approved").map(w => ({ type: w.type, title: w.title, date: w.date })),
    },
    mine: {
      opportunities: opps.map(o => ({ id: o.id, title: o.title, status: o.status, priority: o.priority, kind: o.kind, budget_inr: o.budget_inr, next_action: o.next_action, sir_feedback: o.feedback || null, result: o.result || null })),
      opportunities_to_revise: opps.filter(o => o.status === "changes"),
      partners: partners.map(p => ({ id: p.id, name: p.name, type: p.type, city: p.city, tier: p.tier, rank: p.rank, stage: p.stage, why: p.why, sir_note: p.sir_note || null, next_action: p.next_action, due: p.due })),
      notes: notes.slice(0, 80).map(n => ({ id: n.id, kind: n.kind, title: n.title, body: n.body, to: n.to, status: n.status, due: n.due })),
      last_reviews: reviews.sort((a, b) => String(b.id).localeCompare(String(a.id))).slice(0, 3).map(r => ({ date: r.id, headline: r.headline, decisions_for_sir: r.decisions_for_sir || [] })),
    },
  };
}

const ALEX_OUT = `Return: { "review": { the review object exactly as ALEX.md step 4 defines it; date = today },
  "opps": [ opportunities to add or update, as alex-push.mjs opps takes them; each new or changed one complete (title, opportunity, economics, recommendation, success_criteria, next_action required) ],
  "partners": [ partners to add or update (name, type, tier, why required; never change a stage without Sir's note or evidence) ],
  "notes": [ { "id"?, "kind": "decision|lesson|knowledge|followup|handoff", "title", "body", "to"?: "soniya|raj|sir", "status"?, "due"? } ],
  "moments": { "moments": [ ... ] }  ← ONLY if the selling-moments calendar needs changing; otherwise omit,
  "telegram": "4–6 lines from Alex to Sir" }
You cannot open web pages here: competitor or partner claims need a source already in the data, otherwise leave them out or mark them "to research". The Growth Blueprint is given as text (growth_blueprint_text).`;

async function alexWeekly({ sb, dry }) {
  const today = istDay();
  const input = await alexInput(sb, today);
  const { out, usage, model, fallback_reason } = await claude({
    system: `${doc("src/alex/brief.md")}\n\n---\n${doc("scripts/alex/ALEX.md")}\n\n---\nAd history (scripts/ads/AD-HISTORY.md):\n${doc("scripts/ads/AD-HISTORY.md")}\n\n---\n${SERVER_NOTE}\n${ALEX_OUT}`,
    input: `Today (IST) is ${today}. Data from alex-read.mjs:\n${JSON.stringify(input)}`,
    feature: "agent:alex-weekly", effort: "medium", maxTokens: 24000,
  });
  if (dry) return { dry: true, usage, model, fallback_reason, ...out };
  const now = new Date().toISOString(), res = { opps: [], partners: [] };
  const r = out.review;
  if (r?.headline && r?.review_md) {
    const id = r.date || today, old = await row(sb, AK.reviews, id);
    await upsertRow(sb, AK.reviews, { ...old, ...r, id, via: "server", updated_at: now, created_at: old?.created_at || now }, !old);
    res.review = id;
  } else res.review = { error: "no review in the reply" };
  for (const o of Array.isArray(out.opps) ? out.opps : []) {
    const id = o.id || slug("opp", o.title), old = await row(sb, AK.opps, id);
    const item = { ...old, ...o, id, status: o.status || old?.status || "proposed", feedback: old?.feedback || null, created_at: old?.created_at || now, updated_at: now, by: "alex" };
    if (["title", "opportunity", "economics", "recommendation", "success_criteria", "next_action"].some(k => item[k] == null || item[k] === "")) { res.opps.push({ skipped: o.title }); continue; }
    await upsertRow(sb, AK.opps, item, !old); res.opps.push({ id, title: item.title, updated: !!old });
  }
  for (const p of Array.isArray(out.partners) ? out.partners : []) {
    if (!p?.name || !p.type || !["high", "approach", "long_term", "rejected"].includes(p.tier) || !p.why) { res.partners.push({ skipped: p?.name }); continue; }
    const id = p.id || slug("partner", p.name), old = await row(sb, AK.partners, id);
    await upsertRow(sb, AK.partners, { ...old, ...p, id, stage: p.stage || old?.stage || "not_contacted", sir_note: old?.sir_note || null, created_at: old?.created_at || now, updated_at: now }, false);
    res.partners.push({ id, name: p.name, updated: !!old });
  }
  res.notes = await pushNotes(sb, AK.notes, out.notes, ["decision", "lesson", "knowledge", "followup", "handoff"], ["followup", "handoff"]);
  if (Array.isArray(out.moments?.moments) && out.moments.moments.length) {
    const { error } = await sb.from("app_data").upsert({ key: "alex-moments-v1", value: { ...out.moments, updated_at: now } }, { onConflict: "key" });
    res.moments = error ? { error: error.message } : out.moments.moments.length;
  }
  res.telegram = out.telegram ? await sirTelegram(String(out.telegram), sb) : { skipped: "no telegram" };
  return { usage, model, fallback_reason, ...res };
}

/* ── entry point ─────────────────────────────────────────────────────────── */
const JOBS = { raj_briefing: rajBriefing, soniya_weekly: soniyaWeekly, alex_weekly: alexWeekly };
const LABEL = { raj_briefing: "Raj's morning briefing", soniya_weekly: "Soniya's weekly work", alex_weekly: "Alex's weekly review" };

export async function runAgent({ sb, base, job, dry = false, force = false }) {
  const fn = JOBS[job];
  if (!fn) throw new Error(`unknown job ${job} (${Object.keys(JOBS).join(", ")})`);
  const id = `${job}-${istDay()}`, started = Date.now();
  if (!dry && !force) {
    const was = await row(sb, RUNS_KEY, id);
    if (was && (was.status === "ok" || was.status === "running" && started - Date.parse(was.started_at) < 10 * 60e3)) return { skipped: `already ${was.status} today`, id };
  }
  const mark = (x) => upsertRow(sb, RUNS_KEY, { id, job, dry, started_at: new Date(started).toISOString(), ...x }, true).catch(() => {});
  if (!dry) await mark({ status: "running" });
  try {
    const result = await fn({ sb, base, dry });
    const summary = { status: result.skipped ? "skipped" : "ok", ms: Date.now() - started, usage: result.usage || null, model: result.model, fallback_reason: result.fallback_reason, skipped: result.skipped || undefined,
      telegram: result.telegram?.sent ? "sent" : result.telegram?.error || result.telegram?.skipped || undefined };
    if (!dry) await mark(summary);
    // A dry run keeps its output for reading back (the HTTP reply can be lost on a slow line).
    else await upsertRow(sb, RUNS_KEY, { id: `${id}-dry`, job, dry: true, at: new Date().toISOString(), ...summary, result }, true).catch(() => {});
    return { id, ...summary, result };
  } catch (e) {
    const error = e?.message || String(e);
    if (!dry) {
      await mark({ status: "error", ms: Date.now() - started, error });
      // The briefing has the 09:30 numbers-only fallback; the weekly ones tell Sir.
      if (job !== "raj_briefing") await sirTelegram(`${LABEL[job]} failed on the server today: ${error.slice(0, 300)}`, sb).catch(() => {});
    }
    throw e;
  }
}
