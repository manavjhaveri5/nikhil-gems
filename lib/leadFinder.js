/* Daily lead finder on the server (Sir, 10 Dec 2026: "20–50 new shops daily", "have this run on
   server"). Runs a slice at a time from the 15-minute weekly_tick (api/mail.js) whenever there is
   time left, so no Mac or laptop is needed:
     1. search Etsy listings for crystal keywords, one region at a time (US states, UK, Canada,
        Australia, New Zealand, Ireland), so each pass turns up smaller shops the national search misses
     2. look each new shop up (sales, listings, where it ships from) and keep real crystal resellers
     3. read the shop's own website for a public email (lib/leadEnrich.js)
     4. drop anyone we already know and write the lead with its drafts (lib/leadBuild.js) as stage "new",
        where the outreach autopilot picks it up (lib/outreach.js, 50 new shops a day)
   Etsy's API is shared with the ERP (5,000 requests a day): this stops while 2,500 remain, as the
   Mac script does. Nothing here sends an email. Germany/Austria never get cold email (leadBuild). */
import { createHash } from "node:crypto";
import { adminClient } from "./auth.js";
import { enrichLead } from "./leadEnrich.js";
import { knownSet, buildLeads, host, SEARCH_STONES, profileFromTitles } from "./leadBuild.js";

const KEY = "outreach-finder-v1", LEADS = "outreach-leads-v1";
const RESERVE = 2500;           // Etsy requests always left for the ERP
const WAITING_MAX = 250;        // stop finding while this many new leads with an email are queued
const COUNTRIES = new Set(["US", "GB", "CA", "AU", "NZ", "IE", "JP", "TW", "KR"]);
const LOCS = [
  "California", "Texas", "Florida", "New York", "Pennsylvania", "Illinois", "Ohio", "Georgia", "North Carolina", "Michigan",
  "New Jersey", "Virginia", "Washington", "Arizona", "Massachusetts", "Tennessee", "Indiana", "Maryland", "Missouri", "Wisconsin",
  "Colorado", "Minnesota", "South Carolina", "Alabama", "Louisiana", "Kentucky", "Oregon", "Oklahoma", "Connecticut", "Utah",
  "Nevada", "New Mexico", "Hawaii", "Vermont", "Maine", "Iowa", "Arkansas", "Kansas", "Mississippi", "Nebraska", "Idaho",
  "New Hampshire", "Rhode Island", "Montana", "Delaware", "South Dakota", "North Dakota", "Alaska", "West Virginia", "Wyoming",
  "England", "Scotland", "Wales", "Northern Ireland", "London", "Manchester", "Bristol", "Brighton", "Edinburgh", "Glasgow",
  "Leeds", "Birmingham", "Liverpool", "Cornwall", "Devon", "Yorkshire", "Kent", "Norfolk",
  "Ontario", "British Columbia", "Alberta", "Quebec", "Nova Scotia", "Manitoba", "Saskatchewan", "New Brunswick",
  "Toronto", "Vancouver", "Calgary", "Montreal",
  "New South Wales", "Victoria", "Queensland", "Western Australia", "South Australia", "Tasmania", "Australian Capital Territory",
  "Sydney", "Melbourne", "Brisbane", "Perth", "Adelaide",
  "Auckland", "Wellington", "Canterbury", "Otago", "Waikato", "New Zealand",
  "Dublin", "Cork", "Galway", "Ireland",
  "Japan", "Tokyo", "Osaka", "Taiwan", "Taipei", "South Korea", "Seoul",
];
const KW = ["crystal sphere", "palm stone crystal", "tumbled stones", "crystal heart", "crystal tower", "healing crystals",
  "raw crystal", "crystal shop", "crystal carving", "mini crystal hearts", "gemstone sphere", "chakra crystals"];
const QUERIES = KW.flatMap(k => LOCS.map(loc => ({ k, loc })));   // location changes fastest

const sleep = ms => new Promise(r => setTimeout(r, ms));
const istDay = () => new Date(Date.now() + 5.5 * 36e5).toISOString().slice(0, 10);

function etsyKey() {
  const e = process.env;
  return e.ETSY_API_KEY || (e.ETSY_KEYSTRING && e.ETSY_SHARED_SECRET ? `${e.ETSY_KEYSTRING}:${e.ETSY_SHARED_SECRET}` : e.ETSY_KEYSTRING) || "";
}
class Budget extends Error {}
function etsy(st) {
  const key = etsyKey();
  if (!key) throw new Error("ETSY_KEYSTRING not set");
  return async path => {
    for (let i = 0; i < 3; i++) {
      let r; try { r = await fetch(`https://openapi.etsy.com/v3/application/${path}`, { headers: { "x-api-key": key }, signal: AbortSignal.timeout(15000) }); } catch { await sleep(800); continue; }
      const rem = +r.headers.get("x-remaining-today"); if (Number.isFinite(rem)) st.etsy_left = rem;
      if (r.status === 429) { const w = +r.headers.get("retry-after") || 0; if (w <= 5 && !(rem < RESERVE)) { await sleep(1500 + w * 1000); continue; } throw new Budget("Etsy rate limit"); }
      if (Number.isFinite(rem) && rem < RESERVE) throw new Budget(`Etsy budget: ${rem} left`);
      return r.ok ? r.json() : null;
    }
    return null;
  };
}

async function getRow(db, id) {
  const { data } = await db.from("app_rows").select("data").eq("key", KEY).eq("id", id).maybeSingle();
  return data?.data || null;
}
async function putRow(db, item) {
  const { error } = await db.rpc("app_rows_upsert", { p_key: KEY, p_item: { ...item, updated_at: new Date().toISOString() }, p_prepend: false });
  if (error) throw new Error(error.message);
}
async function leadIds(db) {
  const ids = new Set(); let waiting = 0;
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("app_rows").select("id,data").eq("key", LEADS).eq("deleted", false).range(from, from + 999);
    if (error) throw new Error(error.message);
    for (const r of data) { ids.add(r.id); if (r.data?.stage === "new" && r.data?.email && r.data?.tier !== "C") waiting++; }
    if (data.length < 1000) break;
  }
  return { ids, waiting };
}
const leadId = l => `lead-${createHash("sha1").update((host(l.website) || l.instagram || l.etsy_url || l.name).toLowerCase()).digest("hex").slice(0, 10)}`;

/* A shop's website by trying its name as a domain (a short version of scripts/outreach/resolve.mjs):
   kept only when the page title names the shop and a crystal word. */
const TLD = { US: [".com"], GB: [".co.uk", ".com"], CA: [".ca", ".com"], AU: [".com.au", ".com"], NZ: [".co.nz", ".com"], IE: [".ie", ".com"], JP: [".jp", ".com"], TW: [".com.tw", ".com"], KR: [".co.kr", ".com"] };
const CRYS = /crystal|mineral|gem|stone|metaphysical|spiritual|tarot|witch|healing|fossil/i;
async function resolveSite(l) {
  const words = String(l.name).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9 ]/g, "").split(/\s+/).filter(Boolean);
  const core = words.filter(w => !["the", "and", "of", "shop"].includes(w));
  if (!core.length) return "";
  for (const sl of [...new Set([words.join(""), core.join("")])]) for (const t of TLD[l.country] || [".com"]) {
    const u = `https://www.${sl}${t}`;
    try {
      const r = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0" }, redirect: "follow", signal: AbortSignal.timeout(7000) });
      if (!r.ok) continue;
      const html = (await r.text()).slice(0, 150000);
      const meta = `${(html.match(/<title[^>]*>([^<]*)/i) || [])[1] || ""} ${(html.match(/name=["']description["'][^>]*content=["']([^"']*)/i) || [])[1] || ""}`;
      const m = meta.toLowerCase().replace(/&amp;/g, "and");
      if (core.every(w => m.includes(w) || m.replace(/\s/g, "").includes(w)) && CRYS.test(meta)) return u;
    } catch { /* next */ }
  }
  return "";
}


/* Free web search for Asian shops, which Etsy barely has (Sir, 11 Dec 2026: "even shops in japan
   china taiwan", "south korea"). Japan through Yahoo! JAPAN, the rest through DuckDuckGo's plain
   HTML page; one query per tick, a few seconds apart, so it stays polite. Marketplaces, blogs,
   travel guides and social sites are skipped: only a shop's own website can give us an email. */
const WEBQ = [
  ...["天然石 専門店 通販", "パワーストーン ショップ 通販", "鉱物 標本 販売 ショップ", "水晶 専門店", "天然石 ショップ 東京", "パワーストーン 店舗 大阪",
    "天然石 店 京都", "天然石 ショップ 福岡", "パワーストーン 名古屋 店", "鉱物 ショップ 札幌", "天然石 ショップ 横浜", "天然石 ショップ 神戸",
    "パワーストーン 仙台 店", "天然石 広島 ショップ", "ヒマラヤ水晶 販売", "スフィア 天然石 販売", "さざれ 天然石 ショップ", "原石 鉱物 通販"].map(q => ({ q, cc: "JP", via: "yj" })),
  ...["水晶 礦石 專賣店", "水晶 店 台北", "水晶 網購 天然石", "水晶 原礦 台中 店", "水晶 高雄 店", "水晶球 原礦 專賣", "礦石 標本 專賣店"].map(q => ({ q, cc: "TW", via: "ddg", kl: "tw-tzh" })),
  ...["원석 크리스탈 쇼핑몰", "크리스탈 원석 매장 서울", "천연석 원석 판매", "힐링 크리스탈 샵", "원석 팔찌 크리스탈 쇼핑몰", "광물 표본 판매"].map(q => ({ q, cc: "KR", via: "ddg", kl: "kr-kr" })),
  ...["crystal shop hong kong", "水晶店 香港", "水晶 原石 专卖店 官网", "水晶 矿石 网店"].map((q, i) => ({ q, cc: i < 2 ? "HK" : "CN", via: "ddg", kl: i < 2 ? "hk-tzh" : "cn-zh" })),
];
const SKIPHOST = /amazon|rakuten|yahoo|mercari|minne|creema|instagram|facebook|youtube|wikipedia|tripadvisor|trippose|ktriptips|naver|tistory|daum|kakao|coupang|11st|gmarket|auction\.co|taobao|tmall|jd\.com|xiaohongshu|zhihu|baidu|sohu|163\.com|douyin|pinkoi|shopee|ruten|momo|pchome|etsy|ebay|aliexpress|alibaba|ameblo|hatena|note\.com|goo\.ne|livedoor|fc2|blog|google|apple|line\.me|klook|kkday|trip\.com|lonelyplanet|timeout|dcard|ptt|mobile01|yelp|duckduckgo|tiktok|pinterest|twitter|x\.com|linkedin|wikiwand|jalan|tabelog|retty|gnavi|hotpepper|weblio|kotobank|prtimes|nikkei|asahi|yomiuri|news/i;
async function webSearch(w, page = 0) {
  const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
  // Later passes over the same query read deeper result pages (up to the 5th).
  const url = w.via === "yj" ? `https://search.yahoo.co.jp/search?p=${encodeURIComponent(w.q)}${page ? `&b=${page * 10 + 1}` : ""}` : `https://html.duckduckgo.com/html/?q=${encodeURIComponent(w.q)}&kl=${w.kl}${page ? `&s=${page * 30}&dc=${page * 30 + 1}` : ""}`;
  try {
    const r = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "ja,zh-TW,ko,en;q=0.5" }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return [];
    const html = await r.text();
    const urls = w.via === "yj"
      ? [...html.matchAll(/href="(https?:\/\/[^"]+)"/g)].map(m => m[1])
      : [...html.matchAll(/uddg=([^&"]+)/g)].map(m => decodeURIComponent(m[1]));
    const out = new Map();
    for (const u of urls) { try { const x = new URL(u); const h = x.hostname.replace(/^www\./, ""); if (!SKIPHOST.test(h) && !/yimg|s\.yimg/.test(h)) out.set(h, x.origin); } catch { /* skip */ } }
    return [...out.entries()].slice(0, 12);
  } catch { return []; }
}
const LOCAL_CRYS = /crystal|mineral|gem|stone|天然石|パワーストーン|水晶|鉱物|原石|礦石|矿石|크리스탈|원석|천연석|광물/i;
const cleanTitle = t => String(t || "").split(/\s*[|｜\-–—:：【】]\s*/).filter(Boolean)[0]?.slice(0, 60) || "";

/* Re-check leads flagged recheck:true against what the shop really lists (21 Dec 2026). Etsy shops:
   listing titles. Queued shops that fit get fresh drafts; queued shops that don't are skipped.
   Shops already emailed that don't fit get no more follow-ups. Website shops: re-read the site
   with the stricter signals and rebuild the drafts. Uses the same Etsy budget guard. */
export async function recheckTick({ db = adminClient(), st = {}, left = () => 60_000, limit = 40 } = {}) {
  const out = { rechecked: 0, refit: 0, skipped: 0, stopped: 0 };
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("app_rows").select("data").eq("key", LEADS).eq("deleted", false).eq("data->>recheck", "true").range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...data.map(r => r.data)); if (data.length < 1000) break;
  }
  out.waiting = rows.length;
  let g; const get = path => (g ||= etsy(st))(path); // made on first use, so website shops need no Etsy key
  const save = async l => { const { error } = await db.rpc("app_rows_upsert", { p_key: LEADS, p_item: { ...l, updated_at: new Date().toISOString() }, p_prepend: false }); if (error) throw new Error(error.message); };
  const day = new Date().toISOString().slice(0, 10);
  const log = (l, what) => [...(l.log || []), { at: new Date().toISOString(), what, via: "" }];
  let done = 0;
  try {
    // Website shops first (no Etsy calls), then Etsy shops while the budget allows.
    for (const l of rows.sort((a, b) => (a.source === "etsy") - (b.source === "etsy"))) {
      if (left() < 30_000 || done >= limit) break;
      done++;
      let profile = null, cand = null;
      if (l.source === "etsy" && l.etsy_url) {
        const shopName = l.etsy_url.split("/shop/")[1]?.split(/[/?#]/)[0];
        let sid = l.shop_id;
        if (!sid) { const j = await get(`shops?shop_name=${encodeURIComponent(shopName)}&limit=1`); sid = j?.results?.[0]?.shop_id; }
        if (sid) { const lj = await get(`shops/${sid}/listings/active?limit=100`); profile = profileFromTitles((lj?.results || []).map(x => x.title)); }
        if (!profile) continue; // shop gone or Etsy hiccup: try again next tick
        cand = { source: "etsy", country: l.country, name: shopName, display: l.name, etsy_url: l.etsy_url, sold: l.sold, since: (l.why.match(/since (\d{4})/) || [])[1], listings: profile.total, email: l.email, website: l.website, instagram: l.instagram, stone: l.stone, profile, shop_id: sid };
      } else {
        cand = { source: l.source, country: l.country, name: l.name, display: l.name, city: l.city, segment: l.segment, email: l.email, website: l.website, instagram: l.instagram, stone: l.stone };
        if (cand.website) await enrichLead(cand); else cand.signals = [];
        cand.email = l.email; // never swap the address we already use
      }
      out.rechecked++;
      const fit = !profile || profile.fit;
      if (!fit) {
        const why = `Not a crystal shop: ${profile.loose} of ${profile.total} listings are crystal pieces (recheck ${day}).`;
        if (l.stage === "new") { await save({ ...l, recheck: false, profile, stage: "skip", next_followup: null, note: [l.note, why].filter(Boolean).join(" "), log: log(l, "skip: not a crystal shop") }); out.skipped++; }
        else { await save({ ...l, recheck: false, profile, next_followup: null, note: [l.note, `${why} Follow-ups stopped.`].filter(Boolean).join(" "), log: log(l, "follow-ups stopped: not a crystal shop") }); out.stopped++; }
        continue;
      }
      const built = buildLeads([cand], new Set()).leads[0];
      if (l.stage === "new" && built) { await save({ ...l, ...built, name: l.name, email: l.email, tier: l.tier === "C" ? "C" : built.tier, recheck: false, log: log(l, "rechecked: drafts rebuilt") }); out.refit++; }
      else await save({ ...l, recheck: false, ...(profile ? { profile } : {}), why: built?.why || l.why });
    }
  } catch (e) { if (!(e instanceof Budget)) throw e; out.etsy_stopped = e.message; }
  return out;
}

/* One slice of work. Returns what it did; safe to call every 15 minutes. */
export async function leadTick({ budgetMs = 120_000, force = false } = {}) {
  const t0 = Date.now(), left = () => budgetMs - (Date.now() - t0);
  const db = adminClient();
  const st = (await getRow(db, "state")) || { id: "state", qi: 0, pool: {}, cands: [] };
  const seenRow = (await getRow(db, "seen")) || { id: "seen", ids: [] };
  const seen = new Set(seenRow.ids);
  const today = istDay();
  if (st.day !== today) { st.day = today; st.today = { searched: 0, looked_up: 0, kept: 0, enriched: 0, pushed: 0 }; }
  const out = { searched: 0, looked_up: 0, kept: 0, enriched: 0, pushed: 0 };
  if (left() > 60_000) { try { out.recheck = await recheckTick({ db, st, left }); } catch (e) { out.recheck = { error: e.message }; } }
  const { ids: existing, waiting } = await leadIds(db);
  out.waiting = waiting;
  if (waiting >= WAITING_MAX && !force) { out.skipped = `queue full (${waiting} new leads waiting)`; return out; }
  const get = etsy(st);
  try {
    // 1. Search: refill the pool of shop ids when it runs low.
    while (Object.keys(st.pool).length < 90 && out.searched < 12 && left() > 60_000) {
      const q = QUERIES[st.qi % QUERIES.length]; st.qi++;
      const j = await get(`listings/active?keywords=${encodeURIComponent(q.k)}&limit=100&sort_on=score&shop_location=${encodeURIComponent(q.loc)}`);
      for (const l of j?.results || []) if (!seen.has(l.shop_id)) st.pool[l.shop_id] = (st.pool[l.shop_id] || 0) + 1;
      out.searched++; await sleep(250);
    }
    // 1a. Two searches a tick for our uncommon stones (Sir, 11 Dec 2026: "print stone, rosetta,
    // rhodusite … use those keywords to find buyers"): any country, deeper pages on later passes.
    // A shop that sells one of them already buys unusual material, so it's the best fit there is.
    st.stone ||= {};
    for (let n = 0; n < 2 && left() > 60_000; n++) {
      const ri = st.ri || 0, stone = SEARCH_STONES[ri % SEARCH_STONES.length]; st.ri = ri + 1;
      const off = (Math.floor(ri / SEARCH_STONES.length) % 3) * 100;
      const j = await get(`listings/active?keywords=${encodeURIComponent(stone)}&limit=100&offset=${off}&sort_on=score`);
      // Etsy matches loosely ("Print Stone" finds art prints): the stone must be in the listing title.
      const term = stone.replace(/ from .*/, "").toLowerCase();
      for (const l of j?.results || []) if (!seen.has(l.shop_id) && String(l.title || "").toLowerCase().includes(term)) { st.pool[l.shop_id] = (st.pool[l.shop_id] || 0) + 2; st.stone[l.shop_id] ||= stone; }
      out.searched++; await sleep(250);
    }
    // 2. Look shops up, best-matching first, 3 a second.
    const ids = Object.keys(st.pool).sort((a, b) => st.pool[b] - st.pool[a]).slice(0, 60);
    for (let i = 0; i < ids.length && left() > 50_000; i += 3) {
      await Promise.all(ids.slice(i, i + 3).map(async id => {
        const hits = st.pool[id], stone = st.stone?.[id] || ""; delete st.pool[id]; if (st.stone) delete st.stone[id];
        const s = await get(`shops/${id}`); seen.add(+id); out.looked_up++;
        if (!s || s.is_vacation) return;
        const from = s.shipping_from_country_iso || s.shop_location_country_iso;
        if (!COUNTRIES.has(from)) return;
        if ((s.transaction_sold_count || 0) < 100 || s.transaction_sold_count > 60000 || (s.listing_active_count || 0) < 15) return;
        const text = [s.title, s.announcement, s.policy_seller_info, s.policy_additional, s.sale_message].filter(Boolean).join("\n");
        // A crystal shop says so in its name, title or announcement (drops pet, plant and craft shops that sell one crystal item).
        if (!stone && !/crystal|mineral|gem|stone|rock|quartz|metaphysical|spiritual|healing|chakra|reiki|witch|tarot|fossil|geode|agate/i.test(`${s.shop_name} ${s.title || ""} ${s.announcement || ""}`)) return;
        // What it really sells, from its own listing titles: crafts, jewellery and gift shops stop here.
        const lj = await get(`shops/${id}/listings/active?limit=100`);
        const profile = profileFromTitles((lj?.results || []).map(x => x.title));
        if (!profile.fit) return;
        const ig = (text.match(/(?:instagram\.com\/|@)([A-Za-z0-9._]{3,30})/i) || [])[1] || "";
        st.cands.push({ source: "etsy", country: from, name: s.shop_name, etsy_url: `https://www.etsy.com/shop/${s.shop_name}`, title: s.title || "",
          sold: s.transaction_sold_count, listings: s.listing_active_count, favs: s.num_favorers, hits, since: new Date(s.create_date * 1000).toISOString().slice(0, 7), stone,
          instagram: /^(gmail|yahoo|hotmail|outlook|icloud)/i.test(ig) ? "" : ig, email: (text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i) || [])[0] || "",
          website: (text.match(/https?:\/\/(?!www\.etsy|etsy\.|instagram|facebook|tiktok)[^\s)"'<>]+/i) || [])[0] || "", blurb: String(s.announcement || "").slice(0, 400), profile, shop_id: +id });
        out.kept++;
      }));
      await sleep(1000);
    }
  } catch (e) { if (!(e instanceof Budget)) throw e; out.etsy_stopped = e.message; }
  // 1b. One free web search (Japan, Taiwan, Korea, Hong Kong, China), new shop websites only.
  const webSeen = new Set(seenRow.web || []);
  if (left() > 45_000 && st.cands.length < 40) {
    const wi = st.wi || 0, w = WEBQ[wi % WEBQ.length]; st.wi = wi + 1;
    for (const [h, origin] of await webSearch(w, Math.floor(wi / WEBQ.length) % 5)) {
      if (webSeen.has(h)) continue; webSeen.add(h);
      st.cands.push({ source: "web", country: w.cc, name: "", website: origin, web_query: w.q, segment: "online_shop" });
    }
    out.web_searched = 1;
  }
  // 3. Find a website and a public email for each kept shop.
  for (const c of st.cands) {
    if (c.done || left() < 25_000) continue;
    if (!c.website) c.website = await resolveSite(c);
    if (c.website) await enrichLead(c);
    if (c.source === "web") {
      // Keep only real stone shops with an email; name them from their own page title.
      // Wholesalers (卸問屋, 批發, 도매) stay: we sell B2B, they are main buyers (Sir, 11 Dec 2026).
      if (!c.email || !LOCAL_CRYS.test(`${c.title_tag || ""} ${c.desc || ""}`)) c.drop = true;
      if (/卸問屋|卸売|卸販売|批發|批发|도매|wholesale/i.test(`${c.title_tag || ""} ${c.desc || ""}`)) (c.signals ||= []).includes("wholesale") || c.signals.push("wholesale");
      c.name ||= cleanTitle(c.title_tag) || new URL(c.website).hostname.replace(/^www\./, "");
    }
    c.done = true; out.enriched++;
  }
  // 4. Build and write the finished ones as new leads (never touching an existing lead).
  const ready = st.cands.filter(c => c.done);
  if (ready.length) {
    const known = await knownSet(db);
    const { leads } = buildLeads(ready, known);
    const now = new Date().toISOString();
    for (const l of leads) {
      if (l.tier === "C" || !l.email) continue;
      const id = leadId(l);
      if (existing.has(id)) continue;
      const { error } = await db.rpc("app_rows_upsert", { p_key: LEADS, p_item: { ...l, id, stage: "new", found_by: "server", created_at: now, updated_at: now }, p_prepend: false });
      if (error) throw new Error(error.message);
      existing.add(id); out.pushed++;
    }
    st.cands = st.cands.filter(c => !c.done);
  }
  for (const k of Object.keys(out)) if (typeof out[k] === "number" && k !== "waiting") st.today[k] = (st.today[k] || 0) + out[k];
  st.last_at = new Date().toISOString(); st.last = out;
  await putRow(db, st);
  await putRow(db, { id: "seen", ids: [...seen], web: [...webSeen] });
  return out;
}

export async function leadStatus() {
  const db = adminClient();
  const st = await getRow(db, "state");
  return { day: st?.day, today: st?.today, last_at: st?.last_at, last: st?.last, pool: Object.keys(st?.pool || {}).length, cands: (st?.cands || []).length, qi: st?.qi, queries: QUERIES.length, etsy_left: st?.etsy_left };
}
