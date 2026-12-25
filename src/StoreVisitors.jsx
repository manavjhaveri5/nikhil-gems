/* Store → Visitors: who is on eartheditions.co right now, where visitors come
   from, and what each one looked at and did.

   The storefront records page views and actions (add to cart, checkout,
   purchase, newsletter sign-up) in site_events, and keeps one row per open
   visit in site_live, refreshed every 30 s. A visitor is an anonymous id in
   their browser; their name or email shows once they sign up or buy. Places
   come from the visitor's IP address at the time (no IP is kept) — the
   country is reliable, the city approximate.

   The same tab shows atyahara.com (the Atyahara button): its visitors' ids
   start "aty-". That site also notes how long each page was on screen, how
   far down people got, which ad they came from and how far checkout went. */
import { useState, useEffect, useMemo, useCallback } from "react";
import { supabase } from "./supabase.js";
import { C, mob } from "./lmTheme.js";
// Likely bots (one-page China/Singapore hits, data-centre crawlers) are left out unless asked for.
import { botLike } from "../lib/siteBots.js";

const card = { background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12 };
const btn = (on = false) => ({ background: on ? C.ink : C.surface, color: on ? "#fff" : C.ink, border: on ? "none" : `1px solid ${C.border}`, borderRadius: 999, padding: "6px 13px", fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" });
const lab = { fontSize: 9.5, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .6 };
const flag = cc => /^[A-Z]{2}$/.test(cc || "") ? String.fromCodePoint(...[...cc].map(c => 127397 + c.charCodeAt(0))) : "🌐";
const COUNTRY = (() => { try { return new Intl.DisplayNames(["en"], { type: "region" }); } catch { return null; } })();
const countryName = cc => { try { return cc ? COUNTRY?.of(cc) || cc : "Unknown"; } catch { return cc || "Unknown"; } };
const place = x => [x.city, countryName(x.country)].filter(Boolean).join(", ");
const ago = t => { const s = Math.max(0, (Date.now() - new Date(t)) / 1e3); return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };
const dur = ms => { const s = Math.round(ms / 1e3); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m`; };
const time = t => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const day = t => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const TAIL = / (\||·) (Earth Editions|Atyahara)$/;
const pageName = e => e.handle ? (e.title || e.handle).replace(TAIL, "") : e.path === "/" ? "Home" : (e.title || e.path).replace(TAIL, "");
const ACTION = { add_to_cart: "🛒 Added to cart", checkout: "💳 Went to checkout", purchase: "✅ Bought", signup: "✉️ Joined the list", option: "Picked an option", search: "🔍 Searched",
  whatsapp: "💬 Tapped WhatsApp", instagram: "📷 Went to our Instagram", cart: "Opened the bag", remove: "➖ Took out of the bag", checkout_open: "💳 Payment window opened", checkout_closed: "✖️ Payment window closed", checkout_failed: "⚠️ Payment window didn't open" };
const RANGES = [["today", "Today"], ["7d", "7 days"], ["30d", "30 days"], ["90d", "90 days"]];
const since = r => { const d = new Date(); if (r === "today") d.setHours(0, 0, 0, 0); else d.setDate(d.getDate() - ({ "7d": 7, "90d": 90 }[r] || 30)); return d.toISOString(); };

// What a page-time note says: "42s on screen · scrolled 80% · 3 of 5 photos".
const readNote = d => [`${dur((+d.secs || 0) * 1e3)} on screen`, d.scroll ? `scrolled ${d.scroll}%` : "", d.of ? `${d.photos} of ${d.of} photos` : ""].filter(Boolean).join(" · ");
const detail = e => { const d = e.data || {}; return [d.title, d.qty > 1 && `×${d.qty}`, typeof d.items === "string" && d.items, d.how, e.type === "checkout" && d.currency === "INR" && `₹${(+d.value || 0).toLocaleString("en-IN")}`,
  e.type === "checkout_closed" && d.secs && `after ${dur(d.secs * 1e3)}`, e.type === "purchase" && d.cod === 1 && "cash on delivery"].filter(Boolean).join(" · "); };

async function pages(build, max = 20000) {
  const out = [];
  for (let from = 0; from < max; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

export default function VisitorsTab({ showToast, site: eeSite }) {
  const [aty, setAty] = useState(false);          // which shop: Earth Editions or Atyahara
  const [names, setNames] = useState({});         // Meta campaign / ad set / ad id → name
  const site = aty ? "https://atyahara.com" : eeSite;
  const usd = n => aty ? `₹${Math.round(n).toLocaleString("en-IN")}` : `$${Math.round(n).toLocaleString("en-US")}`;
  const mine = useCallback(qy => aty ? qy.like("vid", "aty-%") : qy.not("vid", "like", "aty-%"), [aty]);
  const [range, setRange] = useState("today");
  const [staff, setStaff] = useState(false);
  const [bots, setBots] = useState(false);
  const [unpaid, setUnpaid] = useState([]);
  const [events, setEvents] = useState(null);
  const [live, setLive] = useState([]);
  const [who, setWho] = useState({});
  const [open, setOpen] = useState(null);
  const [missing, setMissing] = useState(false);

  const loadLive = useCallback(async () => {
    let qy = supabase.from("site_live").select("*").gt("last_seen", new Date(Date.now() - 200e3).toISOString()).order("started_at", { ascending: false }).limit(200);
    if (!staff) qy = qy.eq("is_staff", false);
    const { data, error } = await mine(qy);
    if (error) { if (/site_live|does not exist|schema cache/i.test(error.message)) setMissing(true); return; }
    setLive(data || []);
  }, [staff, mine]);
  const load = useCallback(async () => {
    try {
      const [ev, ids] = await Promise.all([
        pages(() => { let qy = supabase.from("site_events").select("*").gte("at", since(range)).order("at", { ascending: false }); qy = mine(qy); return staff ? qy : qy.eq("is_staff", false); }),
        // Names and emails, from any sign-up or purchase ever — so a returning buyer is recognised.
        pages(() => mine(supabase.from("site_events").select("vid,data,at").in("type", ["signup", "purchase"])).order("at", { ascending: false }), 5000),
      ]);
      const w = {};
      for (const r of ids) if (!w[r.vid] && (r.data?.email || r.data?.name)) w[r.vid] = { email: r.data.email || "", name: r.data.name || "" };
      setWho(w); setEvents(ev); setMissing(false);
      // Unpaid checkouts (Razorpay, India) carry the buyer's name: matched to their visit below.
      const { data: up } = await supabase.from("store_orders").select("number,name,email,total,currency,created_at,gateway").eq("status", "pending").gte("created_at", since(range));
      setUnpaid((up || []).filter(o => o.gateway !== "cod" && /^ATY-/.test(o.number || "") === aty));   // cash on delivery is a placed order, not an unpaid one
      if (aty) { const { data: nm } = await supabase.from("app_data").select("value").eq("key", "ng-meta-names-v1").maybeSingle(); setNames(nm?.value || {}); }
    } catch (e) {
      if (/site_events|does not exist|schema cache/i.test(e.message)) { setMissing(true); setEvents([]); }
      else { showToast("⚠ " + e.message); setEvents([]); }
    }
  }, [range, staff, showToast, mine, aty]);
  // Only while someone can see the page: a tab left open in the background kept reading every 10 seconds.
  useEffect(() => { load(); const t = setInterval(() => { if (document.visibilityState === "visible") load(); }, 60e3); return () => clearInterval(t); }, [load]);
  useEffect(() => { loadLive(); const t = setInterval(() => { if (document.visibilityState === "visible") loadLive(); }, 10e3); return () => clearInterval(t); }, [loadLive]);

  const s = useMemo(() => {
    // Turned-away visits (blocked cities, VPNs) are counted on their own, never as visits.
    const blockedEv = (events || []).filter(e => e.type === "blocked");
    const ev = [...(events || [])].filter(e => e.type !== "blocked").reverse();   // oldest first
    const visits = new Map();
    for (const e of ev) {
      let v = visits.get(e.sid);
      if (!v) visits.set(e.sid, v = { sid: e.sid, vid: e.vid, start: e.at, end: e.at, source: e.source || "direct", campaign: e.campaign, referrer: e.referrer, country: e.country, city: e.city, region: e.region, device: e.device, browser: e.browser, os: e.os, lang: e.lang, ad: e.data?.ad || "", events: [] });
      v.end = e.at; v.events.push(e);
    }
    const every = [...visits.values()];
    const all = bots ? every : every.filter(v => !botLike(v));
    for (const v of all) { const l = live.find(x => x.sid === v.sid); if (l && l.last_seen > v.end) v.end = l.last_seen; }
    const did = (v, t) => v.events.some(e => e.type === t);
    // Carts left behind: what went in, how far they got, and who, where an unpaid order (made a moment after the checkout) names them.
    const left = all.filter(v => did(v, "add_to_cart") && !did(v, "purchase")).map(v => {
      const items = [...new Map(v.events.filter(e => e.type === "add_to_cart").map(e => [e.handle || e.data?.title, { title: e.data?.title || e.handle, price: (+e.data?.price || 0) * (+e.data?.qty || 1), handle: e.handle }])).values()];
      const co = v.events.find(e => e.type === "checkout");
      const order = co && unpaid.find(o => Math.abs(new Date(o.created_at) - new Date(co.at)) < 3 * 60e3);
      return { v, items, value: items.reduce((t, i) => t + i.price, 0), checkout: !!co, order, at: (co || v.events.find(e => e.type === "add_to_cart")).at };
    }).sort((a, b) => b.at.localeCompare(a.at));
    const viewedPiece = all.filter(v => v.events.some(e => e.type === "view" && e.handle)).length;
    const kept = all.flatMap(v => v.events);
    const tally = (key, extra = () => ({})) => {
      const m = new Map();
      for (const v of all) { const k = key(v); const r = m.get(k) || { k, visits: 0, carts: 0, buys: 0, ...extra(v) }; r.visits++; if (did(v, "add_to_cart")) r.carts++; if (did(v, "purchase")) r.buys++; m.set(k, r); }
      return [...m.values()].sort((a, b) => b.visits - a.visits);
    };
    const prod = new Map();
    for (const e of kept) if (e.handle && (e.type === "view" || e.type === "add_to_cart")) {
      const r = prod.get(e.handle) || { handle: e.handle, title: "", path: "", views: 0, carts: 0 };
      if (e.type === "view") { r.views++; r.title = r.title || pageName(e); r.path = r.path || e.path; } else r.carts++;
      prod.set(e.handle, r);
    }
    return {
      visits: all.sort((a, b) => b.end.localeCompare(a.end)),
      people: new Set(all.map(v => v.vid)).size,
      views: kept.filter(e => e.type === "view").length,
      carts: all.filter(v => did(v, "add_to_cart")).length,
      checkouts: all.filter(v => did(v, "checkout")).length,
      buys: all.filter(v => did(v, "purchase")).length,
      viewedPiece, left,
      hiddenBots: every.length - all.length,
      sources: tally(v => v.source),
      places: tally(v => `${v.country}|${v.city}`, v => ({ country: v.country, city: v.city })),
      ads: tally(v => v.ad || "").filter(r => r.k),
      devices: tally(v => v.device || "unknown"),
      products: [...prod.values()].sort((a, b) => b.views - a.views).slice(0, 15),
      returning: all.filter(v => all.some(o => o.vid === v.vid && o.start < v.start)).length,
      blocked: blockedEv,
      // One row per IP address: the same connection trying again shows as one, with its count.
      blockedIps: [...blockedEv.filter(e => e.data?.ip).reduce((m, e) => { const r = m.get(e.data.ip) || { ip: e.data.ip, city: e.city || "Unknown", country: e.country, sites: new Set(), why: new Set(), n: 0, last: e.at }; r.n++; r.sites.add(e.data?.site === "trade" ? "Trade" : "Store"); r.why.add(e.data?.reason || ""); if (e.at > r.last) r.last = e.at; return m.set(e.data.ip, r); }, new Map()).values()].sort((a, b) => b.last.localeCompare(a.last)),
      blockedPlaces: [...blockedEv.reduce((m, e) => { const k = `${e.city || "?"}|${e.data?.site || ""}`; const r = m.get(k) || { city: e.city || "Unknown", country: e.country, site: e.data?.site || "", n: 0, last: e.at }; r.n++; if (e.at > r.last) r.last = e.at; return m.set(k, r); }, new Map()).values()].sort((a, b) => b.n - a.n),
    };
  }, [events, live, bots, unpaid]);

  if (missing) return (
    <div style={{ ...card, padding: 24, fontSize: 13.5, lineHeight: 1.6 }}>
      <b>Visitor stats need their database tables.</b> Run the migration <code>supabase/migrations/20261001090000_site_visitors.sql</code> in Supabase → SQL Editor (project ERP). The store starts recording visits as soon as the tables exist.
    </div>
  );

  const Stat = ({ n, l, sub }) => (
    <div style={{ ...card, padding: "12px 14px", flex: "1 1 120px" }}>
      <div style={lab}>{l}</div>
      <div style={{ fontSize: 24, fontWeight: 700, marginTop: 4 }}>{n}</div>
      {sub && <div style={{ fontSize: 11, color: C.inkFaint }}>{sub}</div>}
    </div>
  );
  const pct = (a, b) => b ? `${Math.round(a / b * 100)}%` : "—";
  const Table = ({ title, rows, cols, empty = "Nothing yet." }) => (
    <div style={{ ...card, padding: "12px 14px", minWidth: 0 }}>
      <div style={{ ...lab, marginBottom: 8 }}>{title}</div>
      {!rows.length ? <div style={{ fontSize: 12.5, color: C.inkFaint }}>{empty}</div> : (
        <div style={{ overflowX: "auto" }}><table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
          <thead><tr>{cols.map(([h, , right], c) => <th key={h} style={{ textAlign: right ? "right" : "left", fontWeight: 600, color: C.inkFaint, fontSize: 11, padding: `0 ${c < cols.length - 1 ? 10 : 0}px 6px 0` }}>{h}</th>)}</tr></thead>
          <tbody>{rows.map((r, i) => <tr key={i} style={{ borderTop: `1px solid ${C.border}` }}>{cols.map(([h, f, right], c) => <td key={h} style={{ padding: `6px ${c < cols.length - 1 ? 10 : 0}px 6px 0`, textAlign: right ? "right" : "left", maxWidth: right ? undefined : 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f(r)}</td>)}</tr>)}</tbody>
        </table></div>
      )}
    </div>
  );

  return (
    <div style={{ display: "grid", gap: 14 }}>
      <div style={{ display: "flex", gap: 6 }}>
        {[[false, "Earth Editions"], [true, "Atyahara"]].map(([k, l]) => <button key={l} onClick={() => { if (k === aty) return; setAty(k); setEvents(null); setLive([]); setUnpaid([]); setWho({}); setOpen(null); }} style={btn(aty === k)}>{l}</button>)}
      </div>
      {/* Right now */}
      <div style={{ ...card, padding: "14px 16px", borderColor: live.length ? C.green : C.border }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: live.length ? 10 : 0 }}>
          <span style={{ width: 9, height: 9, borderRadius: 9, background: live.length ? C.green : C.inkFaint, boxShadow: live.length ? `0 0 0 4px ${C.greenBg}` : "none" }} />
          <b style={{ fontSize: 15 }}>{live.length} on the site right now</b>
          <span style={{ fontSize: 11.5, color: C.inkFaint }}>updates every 10 s</span>
        </div>
        {live.map(l => (
          <div key={l.sid} style={{ display: "flex", gap: 10, alignItems: "center", fontSize: 13, padding: "6px 0", borderTop: `1px solid ${C.border}`, flexWrap: "wrap" }}>
            <span style={{ fontSize: 16 }}>{flag(l.country)}</span>
            <span style={{ minWidth: 140 }}>{place(l)}{who[l.vid] ? <b> · {who[l.vid].name || who[l.vid].email}</b> : ""}</span>
            <a href={`${site}${l.path}`} target="_blank" rel="noreferrer" style={{ flex: 1, minWidth: 160, color: C.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{(l.title || l.path).replace(TAIL, "")}</a>
            <span style={{ color: C.inkMid }}>{l.source || "direct"} · {l.device}</span>
            <span style={{ color: C.inkFaint, fontSize: 12 }}>on site {dur(new Date(l.last_seen) - new Date(l.started_at))}</span>
          </div>
        ))}
      </div>

      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        {RANGES.map(([k, l]) => <button key={k} onClick={() => setRange(k)} style={btn(range === k)}>{l}</button>)}
        <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12.5, color: C.inkMid, marginLeft: 6 }}><input type="checkbox" checked={staff} onChange={e => setStaff(e.target.checked)} />Include staff</label>
        <label title="One-page visits from China, Singapore and data-centre towns (Ashburn, Council Bluffs…), and direct hits on old Wix links: bots reading the site, not shoppers" style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12.5, color: C.inkMid }}><input type="checkbox" checked={bots} onChange={e => setBots(e.target.checked)} />Include likely bots{events && !bots && s.hiddenBots ? ` (${s.hiddenBots})` : ""}</label>
        <div style={{ flex: 1 }} /><button onClick={() => { load(); loadLive(); }} style={btn()}>↻ Refresh</button>
      </div>

      {!events ? <div style={{ color: C.inkFaint, fontSize: 13 }}>Loading…</div> : <>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <Stat n={s.people} l="Visitors" sub={`${s.returning} returning visit${s.returning === 1 ? "" : "s"}`} />
          <Stat n={s.visits.length} l="Visits" />
          <Stat n={s.views} l="Pages viewed" sub={s.visits.length ? `${(s.views / s.visits.length).toFixed(1)} per visit` : ""} />
          <Stat n={s.carts} l="Added to cart" sub={`${pct(s.carts, s.visits.length)} of visits`} />
          <Stat n={s.checkouts} l="Checkouts" />
          <Stat n={s.buys} l="Bought" sub={`${pct(s.buys, s.visits.length)} of visits`} />
        </div>

        {/* How far visits get, and what was left behind on the way. */}
        <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "minmax(0,1fr) minmax(0,1.4fr)", gap: 14 }}>
          <div style={{ ...card, padding: "12px 14px" }}>
            <div style={{ ...lab, marginBottom: 10 }}>How far visits get</div>
            {[["Visited", s.visits.length], ["Looked at a piece", s.viewedPiece], ["Added to cart", s.carts], ["Went to checkout", s.checkouts], ["Paid", s.buys]].map(([l, n], i, a) => (
              <div key={l} style={{ display: "grid", gridTemplateColumns: "118px 1fr 44px 52px", gap: 8, alignItems: "center", fontSize: 12.5, padding: "4px 0" }}>
                <span>{l}</span>
                <div style={{ height: 8, background: C.card, borderRadius: 4, overflow: "hidden" }}><div style={{ width: s.visits.length ? `${Math.max(n ? 1.5 : 0, n / s.visits.length * 100)}%` : 0, height: "100%", background: i === a.length - 1 ? C.green : C.ink, borderRadius: 4 }} /></div>
                <b style={{ textAlign: "right" }}>{n}</b>
                <span style={{ textAlign: "right", color: C.inkFaint, fontSize: 11 }}>{i ? pct(n, a[i - 1][1]) : ""}</span>
              </div>
            ))}
            <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 6 }}>The right-hand % is of the step above.</div>
            <div style={{ display: "flex", gap: 10, marginTop: 12, flexWrap: "wrap" }}>
              {[["Left in the cart", s.left.filter(x => !x.checkout)], ["Left at payment", s.left.filter(x => x.checkout)]].map(([l, rows]) => (
                <div key={l} style={{ flex: "1 1 120px", background: C.card, borderRadius: 8, padding: "8px 10px" }}>
                  <div style={lab}>{l}</div>
                  <div style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>{rows.length} <span style={{ fontSize: 12, fontWeight: 600, color: C.inkMid }}>· {usd(rows.reduce((t, x) => t + x.value, 0))}</span></div>
                </div>
              ))}
            </div>
          </div>
          <Table title={`Left without buying — ${s.left.length}`} rows={s.left.slice(0, 30)} empty="No carts left behind in this period."
            cols={[["When", r => `${day(r.at)} ${time(r.at)}`], ["Who", r => r.order ? <b>{r.order.name}</b> : who[r.v.vid] ? <b>{who[r.v.vid].name || who[r.v.vid].email}</b> : `${flag(r.v.country)} ${place(r.v)}`],
              ["Pieces", r => <span title={r.items.map(i => i.title).join(", ")}>{r.items.map(i => i.title).join(", ")}</span>], ["Value", r => usd(r.value), 1],
              ["Got to", r => r.order ? <span title="In Orders → Unpaid, to follow up">Payment · {r.order.number}</span> : r.checkout ? "Payment" : "Cart"]]} />
        </div>

        {!aty && <Table title={`Turned away — ${s.blocked.length} blocked visit${s.blocked.length === 1 ? "" : "s"} (blocked cities and VPNs, both sites)`}
          rows={s.blockedPlaces.slice(0, 20)} empty="None in this period. (Counted from 5 October 2026.)"
          cols={[["Place", r => `${flag(r.country)} ${r.city}`], ["Site", r => r.site === "trade" ? "Trade" : "Store"], ["Tries", r => r.n, 1], ["Last", r => new Date(r.last).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }), 1]]} />}
        {!aty && s.blockedIps.length > 0 && (
          <Table title={`Turned away by IP address — ${s.blockedIps.length} different`} rows={s.blockedIps.slice(0, 50)}
            cols={[["IP address", r => <span style={{ fontFamily: "monospace" }}>{r.ip}</span>], ["Place", r => `${flag(r.country)} ${r.city}`],
              ["Why", r => [...r.why].map(w => ({ city: "City", vpn: "VPN", vpn_clock: "VPN (India clock)" }[w] || w)).join(", ")], ["Site", r => [...r.sites].join(", ")],
              ["Tries", r => r.n, 1], ["Last", r => new Date(r.last).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }), 1]]} />
        )}

        <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "1fr 1fr", gap: 14 }}>
          {aty && <Table title="Ads" rows={s.ads.slice(0, 12)} empty="No visits from ads in this period." cols={[["Ad", r => names[r.k] || `Ad ${r.k}`], ["Visits", r => r.visits, 1], ["Carts", r => r.carts, 1], ["Bought", r => r.buys, 1], ["Cart rate", r => pct(r.carts, r.visits), 1]]} />}
          <Table title="Where visits come from" rows={s.sources.slice(0, 12)} cols={[["Source", r => r.k], ["Visits", r => r.visits, 1], ["Carts", r => r.carts, 1], ["Bought", r => r.buys, 1], ["Cart rate", r => pct(r.carts, r.visits), 1]]} />
          <Table title="Where visitors are" rows={s.places.slice(0, 12)} cols={[["Place", r => `${flag(r.country)} ${place(r)}`], ["Visits", r => r.visits, 1], ["Carts", r => r.carts, 1], ["Bought", r => r.buys, 1]]} />
          <Table title="Most viewed pieces" rows={s.products} cols={[["Piece", r => <a href={aty ? `${site}${r.path}` : `${site}/products/${r.handle}`} target="_blank" rel="noreferrer" style={{ color: C.ink }}>{r.title}</a>], ["Views", r => r.views, 1], ["Carts", r => r.carts, 1]]} />
          <Table title="Devices" rows={s.devices} cols={[["Device", r => r.k], ["Visits", r => r.visits, 1], ["Cart rate", r => pct(r.carts, r.visits), 1]]} />
        </div>

        <div style={{ ...card, padding: "12px 14px" }}>
          <div style={{ ...lab, marginBottom: 8 }}>Visits · newest first · tap one to see what they did</div>
          {!s.visits.length && <div style={{ fontSize: 12.5, color: C.inkFaint }}>No visits in this period yet.</div>}
          {s.visits.slice(0, 150).map(v => {
            const id = who[v.vid], isOpen = open === v.sid;
            const others = s.visits.filter(o => o.vid === v.vid && o.sid !== v.sid);
            const acts = v.events.filter(e => e.type !== "view" && e.type !== "read");
            return (
              <div key={v.sid} style={{ borderTop: `1px solid ${C.border}` }}>
                <div onClick={() => setOpen(isOpen ? null : v.sid)} style={{ display: "flex", gap: 10, alignItems: "center", fontSize: 13, padding: "8px 0", cursor: "pointer", flexWrap: "wrap" }}>
                  <span style={{ fontSize: 16 }}>{flag(v.country)}</span>
                  <span style={{ minWidth: 150, flex: "1 1 150px" }}>{id ? <b>{id.name || id.email}</b> : place(v)}{id ? <span style={{ color: C.inkFaint }}> · {place(v)}</span> : ""}</span>
                  <span style={{ color: C.inkMid, minWidth: 110 }}>{v.source}{v.ad ? ` · ${names[v.ad] || `ad ${v.ad}`}` : v.campaign ? ` · ${names[v.campaign] || v.campaign}` : ""}</span>
                  <span style={{ color: C.inkMid }}>{v.events.filter(e => e.type === "view").length} pages · {dur(new Date(v.end) - new Date(v.start))}</span>
                  {acts.length > 0 && <span style={{ fontSize: 12 }}>{[...new Set(acts.map(e => ACTION[e.type]?.split(" ")[0]).filter(x => x && !/^[A-Z]/i.test(x)))].join(" ")}</span>}
                  <span style={{ color: C.inkFaint, fontSize: 12, marginLeft: "auto" }}>{range === "today" ? time(v.start) : `${day(v.start)} ${time(v.start)}`}</span>
                </div>
                {isOpen && (
                  <div style={{ background: C.card, borderRadius: 8, padding: "10px 12px", marginBottom: 10, fontSize: 12.5, display: "grid", gap: 6 }}>
                    <div style={{ color: C.inkMid }}>
                      {v.device} · {v.os} · {v.browser}{v.lang ? ` · ${v.lang}` : ""} · {place(v)}{v.region ? ` (${v.region})` : ""}
                      {v.referrer ? <> · came from <span title={v.referrer}>{v.referrer.replace(/^https?:\/\//, "").slice(0, 60)}</span></> : ""}
                    </div>
                    {id && <div>{id.name && <b>{id.name}</b>} {id.email && <a href={`mailto:${id.email}`} style={{ color: C.ink }}>{id.email}</a>}</div>}
                    {others.length > 0 && <div style={{ color: C.inkMid }}>Also visited {others.length} other time{others.length === 1 ? "" : "s"} in this period (first from {others.at(-1).source}, {day(others.at(-1).start)}).</div>}
                    <div style={{ display: "grid", gap: 3, marginTop: 4 }}>
                      {v.events.map((e, i) => {
                        if (e.type === "read") return null;   // shown on the page's own line
                        // The page's last time note before the same page is opened again.
                        const rest = v.events.slice(i + 1), again = rest.findIndex(x => x.type === "view" && x.path === e.path);
                        const read = e.type === "view" && (again < 0 ? rest : rest.slice(0, again)).findLast(x => x.type === "read" && x.path === e.path);
                        const next = v.events.slice(i + 1).find(x => x.type === "view");
                        return (
                          <div key={e.id} style={{ display: "flex", gap: 10 }}>
                            <span style={{ color: C.inkFaint, width: 44, flexShrink: 0 }}>{time(e.at)}</span>
                            {e.type === "view"
                              ? <span style={{ flex: 1 }}><a href={`${site}${e.path}`} target="_blank" rel="noreferrer" style={{ color: C.ink }}>{pageName(e)}</a>{read ? <span style={{ color: C.inkFaint }}> · {readNote(read.data || {})}</span> : next ? <span style={{ color: C.inkFaint }}> · {dur(new Date(next.at) - new Date(e.at))}</span> : ""}</span>
                              : <b style={{ flex: 1 }}>{ACTION[e.type] || e.type}{detail(e) ? ` — ${detail(e)}` : ""}{e.data?.total ? ` · ${e.data.total} ${String(e.data.currency || "").toUpperCase()}` : ""}</b>}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div style={{ fontSize: 11.5, color: C.inkFaint, lineHeight: 1.5 }}>
          Places come from the visitor's internet connection: the country is reliable, the city approximate, and a VPN shows the VPN's location. Names and emails show only for visitors who joined the list or bought. {aty ? "Visitors in the UK and EU are not recorded. What is typed into Shiprocket's payment window can't be seen here, only that it opened and closed. To leave out your own visits, open atyahara.com/?staff=1 once on each of your devices." : "Visitors in the UK and EU are counted only if they agree."}
        </div>
      </>}
    </div>
  );
}
