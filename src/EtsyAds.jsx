import React, { useEffect, useMemo, useState } from "react";
import { C } from "./ui.jsx";
import { loadKFresh, mob } from "./utils.js";
import { ADS_KEY, ADS_LOG_KEY } from "./etsyAdsImport.js";

/* Listing Manager → Etsy → 📣 Etsy Ads (Sir, 21 Dec 2026: "in etsy ad module
   add everything which listings listed performance spend etc — you anyways
   check all stats daily").

   Everything here is read, never changed: Etsy's own Ads numbers as the daily
   14:00 ads task last read them (ng-etsy-ads-v2, src/etsyAdsImport.js), and
   what the task decided (ng-etsy-ads-log-v1, scripts/ads/push-ads-log.mjs).
   Switching ads on or off stays with the task and Sir. */

const usd = c => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const usd0 = c => `$${Math.round(c / 100).toLocaleString("en-US")}`;
const inr = n => `₹${Math.round(n).toLocaleString("en-IN")}`;
const num = n => Math.round(n).toLocaleString("en-IN");
const roasOf = (rev, sp) => sp > 0 ? rev / sp : null;
const fmtDay = d => new Date(d + "T00:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const ago = iso => { const m = Math.round((Date.now() - Date.parse(iso)) / 60000); return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
const STOP_USD = 3500, STOP_CLICKS = 80;   // the stop-loss in cents and clicks (skill etsy-ad-spend-log B1)
const RULE_WORDS = { sir_focus_v2_13dec: "Focus set v2 (Sir, 13 Dec)", sir_added_19dec: "Sir added (19 Dec)", not_in_focus_set: "Not in the focus set", B1_not_in_focus_set: "Not in the focus set",
  sir_ee_off_9dec: "EE ads off (Sir, 9 Dec)", stop_loss: "Stop-loss", playbook_2_6: "Playbook 2.6", "playbook_2.6": "Playbook 2.6" };

const card = { background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: mob ? 12 : 16, marginBottom: 14 };
const eyebrow = { fontSize: 10.5, fontWeight: 800, letterSpacing: ".08em", textTransform: "uppercase", color: C.inkFaint };

function Tile({ label, value, sub, tone }) {
  return (
    <div style={{ flex: mob ? "1 1 45%" : "1 1 0", minWidth: 120, background: C.card, borderRadius: 10, padding: "10px 12px" }}>
      <div style={eyebrow}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 800, color: tone || C.ink, marginTop: 2 }}>{value}</div>
      {sub && <div style={{ fontSize: 11.5, color: C.inkMid }}>{sub}</div>}
    </div>
  );
}

/* Spend per day: one series, so no legend. Days with an ad order carry a
   green dot; the budget is a dashed line. Hover a day for all its numbers. */
function SpendChart({ days, budget }) {
  const [hi, setHi] = useState(null);
  const W = 900, H = 190, P = { l: 40, r: 8, t: 14, b: 22 };
  const max = Math.max(100, ...days.map(d => d[3]), (budget || 0) * 100) * 1.1;
  const bw = (W - P.l - P.r) / Math.max(1, days.length);
  const y = v => P.t + (H - P.t - P.b) * (1 - v / max);
  const ticks = [0, max / 2, max].map(v => Math.round(v / 100) * 100);
  const d = hi != null ? days[hi] : null;
  return (
    <div style={{ position: "relative" }}>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block" }} onMouseLeave={() => setHi(null)} role="img" aria-label="Etsy Ads spend per day">
        {ticks.map(t => <g key={t}><line x1={P.l} x2={W - P.r} y1={y(t)} y2={y(t)} stroke="var(--c-border)" strokeWidth="1" />
          <text x={P.l - 6} y={y(t) + 4} textAnchor="end" fontSize="11" fill="var(--c-inkFaint)">${t / 100}</text></g>)}
        {budget ? <g><line x1={P.l} x2={W - P.r} y1={y(budget * 100)} y2={y(budget * 100)} stroke="var(--c-inkMid)" strokeWidth="1.5" strokeDasharray="5 4" />
          <text x={W - P.r} y={y(budget * 100) - 5} textAnchor="end" fontSize="11" fill="var(--c-inkMid)">budget ${budget}/day</text></g> : null}
        {days.map((x, i) => {
          const h = Math.max(0, y(0) - y(x[3])), bx = P.l + i * bw + Math.min(2, bw * .15), w = Math.max(1, bw - Math.min(4, bw * .3));
          return <g key={x[0]} onMouseEnter={() => setHi(i)}>
            <rect x={P.l + i * bw} y={P.t} width={bw} height={H - P.t - P.b} fill="transparent" />
            {h > 0 && <path d={`M${bx},${y(0)} V${y(x[3]) + Math.min(4, h)} q0,-${Math.min(4, h)} ${Math.min(4, w / 2)},-${Math.min(4, h)} H${bx + w - Math.min(4, w / 2)} q${Math.min(4, w / 2)},0 ${Math.min(4, w / 2)},${Math.min(4, h)} V${y(0)} Z`}
              fill={hi === i ? "var(--c-ink)" : "var(--c-gold)"} />}
            {x[4] > 0 && <circle cx={bx + w / 2} cy={y(x[3]) - 8} r="4.5" fill="var(--c-green)" stroke="var(--c-surface)" strokeWidth="2" />}
          </g>;
        })}
        {[0, Math.floor(days.length / 2), days.length - 1].filter((v, i, a) => days[v] && a.indexOf(v) === i).map(i =>
          <text key={i} x={P.l + i * bw + bw / 2} y={H - 6} textAnchor={i === 0 ? "start" : i === days.length - 1 ? "end" : "middle"} fontSize="11" fill="var(--c-inkFaint)">{fmtDay(days[i][0])}</text>)}
      </svg>
      {d && (
        <div style={{ position: "absolute", top: 4, left: `${Math.min(70, Math.max(2, (hi / days.length) * 100))}%`, background: C.ink, color: "#fff", borderRadius: 8, padding: "7px 10px", fontSize: 12, pointerEvents: "none", whiteSpace: "nowrap", zIndex: 2 }}>
          <b>{fmtDay(d[0])}</b> · {usd(d[3])} spent<br />{num(d[1])} views · {num(d[2])} clicks{d[4] ? <> · <b>{d[4]} order{d[4] === 1 ? "" : "s"} {usd(d[5])}</b></> : ""}
        </div>
      )}
      <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 4 }}>Bars: spend per day (US days; today is still running). <span style={{ color: C.green }}>●</span> a day with an ad order.</div>
    </div>
  );
}

export default function EtsyAds({ shop = "atyahara", erpListings = [] }) {
  const [ads, setAds] = useState(null), [log, setLog] = useState(null), [err, setErr] = useState("");
  const [range, setRange] = useState(30), [show, setShow] = useState("on"), [sort, setSort] = useState("spend"), [q, setQ] = useState(""), [moreLog, setMoreLog] = useState(false);
  const load = () => Promise.all([loadKFresh(ADS_KEY), loadKFresh(ADS_LOG_KEY)]).then(([a, l]) => { setAds(a || {}); setLog(l || {}); }).catch(e => setErr(e.message || String(e)));
  useEffect(() => { load(); const h = () => load(); window.addEventListener("ng-etsy-ads-updated", h); return () => window.removeEventListener("ng-etsy-ads-updated", h); }, []);

  const focusIds = useMemo(() => new Set((log?.focus || []).map(f => String(f.id))), [log]);
  // Our own listing for an Etsy id: its stock location in the ERP, when there is one.
  const erpByEtsy = useMemo(() => { const m = {}; for (const l of erpListings) { const id = l?.platforms?.etsy?.listing_id; if (id) m[String(id)] = l; } return m; }, [erpListings]);

  const days = useMemo(() => (ads?.days || []).slice(-range), [ads, range]);
  const tot = useMemo(() => days.reduce((s, d) => ({ imp: s.imp + d[1], clk: s.clk + d[2], sp: s.sp + d[3], ord: s.ord + d[4], rev: s.rev + d[5] }), { imp: 0, clk: 0, sp: 0, ord: 0, rev: 0 }), [days]);
  const prev = useMemo(() => (ads?.days || []).slice(-2 * range, -range).reduce((s, d) => ({ sp: s.sp + d[3], ord: s.ord + d[4], rev: s.rev + d[5] }), { sp: 0, ord: 0, rev: 0 }), [ads, range]);
  const L = ads ? (range === 7 ? ads.L7 : range === 90 ? ads.L90 : ads.L30) || {} : {};
  const meta = ads?.meta || {};

  const rows = useMemo(() => {
    const ids = new Set([...Object.keys(L), ...Object.keys(meta).filter(id => meta[id][4] === 1)]);
    const t = q.trim().toLowerCase();
    return [...ids].map(id => {
      const m = meta[id] || [`Listing ${id}`, 0, 0, "", -1, "", ""], s = L[id] || [0, 0, 0, 0, 0], s90 = ads?.L90?.[id] || s;
      const stop = focusIds.has(id) && s90[3] === 0 && (s90[2] >= STOP_USD || s90[1] >= STOP_CLICKS) ? "stop" : focusIds.has(id) && s90[3] === 0 && (s90[2] >= STOP_USD * .7 || s90[1] >= STOP_CLICKS * .7) ? "near" : "";
      return { id, title: m[0], price: m[1], qty: m[2], section: m[3], on: m[4], img: m[5], scope: m[6], imp: s[0], clk: s[1], sp: s[2], ord: s[3], rev: s[4], roas: roasOf(s[4], s[2]), focus: focusIds.has(id), stop, loc: erpByEtsy[id]?.officeLocation || "" };
    }).filter(r => (show === "on" ? r.on === 1 : show === "focus" ? r.focus : show === "spent" ? r.sp > 0 : show === "offspent" ? r.on !== 1 && r.sp > 0 : true)
      && (!t || r.title.toLowerCase().includes(t) || r.section.toLowerCase().includes(t) || r.id.includes(t)))
      .sort((a, b) => sort === "orders" ? b.ord - a.ord || b.rev - a.rev : sort === "roas" ? (b.roas ?? -1) - (a.roas ?? -1) : sort === "clicks" ? b.clk - a.clk : sort === "views" ? b.imp - a.imp : sort === "price" ? b.price - a.price : b.sp - a.sp || b.clk - a.clk);
  }, [L, meta, ads, focusIds, erpByEtsy, show, sort, q]);

  const onNow = Object.values(meta).filter(m => m[4] === 1).length;
  const focusOn = Object.keys(meta).filter(id => meta[id][4] === 1 && focusIds.has(id)).length;
  const strays = Object.keys(meta).filter(id => meta[id][4] === 1 && !focusIds.has(id)).length;
  const orders = useMemo(() => (ads?.orders || []).filter(o => { const t = Date.parse(o.bought || o.click); return !t || t >= Date.now() - range * 864e5; })
    .sort((a, b) => (Date.parse(b.bought) || 0) - (Date.parse(a.bought) || 0)), [ads, range]);
  const changes = (log?.changes || []).filter(c => shop === "earth" ? c.shop === "EarthEditions" : c.shop !== "EarthEditions");

  if (err) return <div style={{ ...card, color: C.red }}>Couldn't read the Etsy Ads numbers: {err}</div>;
  if (!ads || !log) return <div style={{ padding: 40, color: C.inkFaint }}>Loading Etsy Ads…</div>;
  if (shop === "earth") return (
    <div style={card}>
      <div style={{ fontSize: 18, fontWeight: 800, color: C.ink }}>EarthEditions ads are off</div>
      <div style={{ fontSize: 13, color: C.inkMid, marginTop: 4 }}>Sir switched them off on {fmtDay(log.ee_off_since || "2026-12-09")} 2026 (no ad order since 30 Nov). The 14:00 task checks every day that nothing is back on, and switches off any new listing Etsy puts on ads by itself. Turning EE ads back on is Sir's call.</div>
      {changes.length > 0 && <div style={{ marginTop: 12 }}><div style={eyebrow}>Recent EE switches</div>{changes.slice(0, 12).map((c, i) => <div key={i} style={{ fontSize: 12.5, color: C.inkMid, padding: "4px 0", borderBottom: `1px solid ${C.border}` }}>{c.date} · <b style={{ color: c.change === "ON" ? C.green : C.red }}>{c.change}</b> · {c.title}</div>)}</div>}
    </div>
  );
  if (!ads.updated_at) return (
    <div style={card}>
      <div style={{ fontSize: 16, fontWeight: 800, color: C.ink }}>No Etsy Ads numbers yet</div>
      <div style={{ fontSize: 13, color: C.inkMid, marginTop: 4 }}>They arrive with the 14:00 ads check, from the Atyahara Etsy Ads page.</div>
    </div>
  );

  const budget = log?.budget?.atyahara ?? ads.budget;
  const roas = roasOf(tot.rev, tot.sp), prevRoas = roasOf(prev.rev, prev.sp);
  const stale = Date.now() - Date.parse(ads.updated_at) > 30 * 3600e3;
  const chip = (k, l) => <button key={k} onClick={() => setShow(k)} style={{ border: `1px solid ${show === k ? C.ink : C.border}`, background: show === k ? C.ink : C.surface, color: show === k ? "#fff" : C.inkMid, borderRadius: 20, padding: "5px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>{l}</button>;
  const th = (k, l, right = true) => <th onClick={k ? () => setSort(k) : undefined} style={{ textAlign: right ? "right" : "left", padding: "6px 8px", fontSize: 10.5, fontWeight: 800, letterSpacing: ".06em", textTransform: "uppercase", color: sort === k ? C.ink : C.inkFaint, cursor: k ? "pointer" : "default", whiteSpace: "nowrap", position: "sticky", top: 0, background: C.surface }}>{l}{sort === k ? " ↓" : ""}</th>;
  const td = { padding: "7px 8px", fontSize: 12.5, textAlign: "right", whiteSpace: "nowrap", borderTop: `1px solid ${C.border}`, color: C.ink };

  return (
    <div>
      {/* Where the numbers stand */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", marginBottom: 12 }}>
        <div style={{ fontSize: 13, color: stale ? C.red : C.inkMid }}>
          {stale ? "⚠ " : ""}Etsy's numbers as of <b>{new Date(ads.updated_at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</b> ({ago(ads.updated_at)}) · budget <b>US${budget ?? "?"}/day</b> · <b>{onNow}</b> on ads now ({focusOn} of {focusIds.size} focus pieces{strays ? `, ${strays} not in the focus set` : ""})
        </div>
        <div style={{ marginLeft: "auto", display: "inline-flex", gap: 2, padding: 3, background: C.card, borderRadius: 10 }}>
          {[7, 30, 90].map(n => <button key={n} onClick={() => setRange(n)} style={{ border: "none", cursor: "pointer", fontSize: 12.5, fontWeight: 800, padding: "6px 12px", borderRadius: 8, background: range === n ? C.surface : "transparent", color: range === n ? C.ink : C.inkMid }}>{n} days</button>)}
        </div>
      </div>
      {log.note && <div style={{ ...card, background: C.card, fontSize: 13, color: C.ink }}><span style={eyebrow}>Today's check</span><div style={{ marginTop: 3 }}>{log.note}</div></div>}

      {/* The headline numbers for the range */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 14 }}>
        <Tile label="Spent" value={usd0(tot.sp)} sub={`${usd(tot.sp / Math.max(1, days.length))} a day · before: ${usd0(prev.sp)}`} />
        <Tile label="Ad orders" value={tot.ord} sub={`before: ${prev.ord}`} tone={tot.ord ? C.green : C.ink} />
        <Tile label="Ad sales" value={usd0(tot.rev)} sub={`before: ${usd0(prev.rev)}`} />
        <Tile label="Return" value={roas == null ? "—" : `${roas.toFixed(1)}×`} sub={`sales per $1 · before ${prevRoas == null ? "—" : prevRoas.toFixed(1) + "×"}`} tone={roas == null ? C.ink : roas >= 3 ? C.green : roas >= 1.75 ? C.amber : C.red} />
        <Tile label="Cost per order" value={tot.ord ? usd0(tot.sp / tot.ord) : "—"} />
        <Tile label="Clicks" value={num(tot.clk)} sub={`${num(tot.imp)} views · ${tot.imp ? ((tot.clk / tot.imp) * 100).toFixed(2) : "0"}% click`} />
      </div>

      <div style={card}><div style={{ ...eyebrow, marginBottom: 8 }}>Spend per day · last {range} days</div><SpendChart days={days} budget={budget} /></div>

      {/* Ad orders */}
      <div style={card}>
        <div style={{ ...eyebrow, marginBottom: 8 }}>Ad orders · last {range} days ({orders.length})</div>
        {!orders.length ? <div style={{ fontSize: 13, color: C.inkMid }}>No ad order in these {range} days.</div>
          : orders.map((o, i) => (
            <div key={i} style={{ display: "flex", gap: 10, alignItems: "center", padding: "7px 0", borderTop: i ? `1px solid ${C.border}` : "none" }}>
              {o.img ? <img src={o.img} alt="" loading="lazy" style={{ width: 44, height: 44, borderRadius: 8, objectFit: "cover", flexShrink: 0 }} /> : <div style={{ width: 44, height: 44, borderRadius: 8, background: C.card }} />}
              <div style={{ flex: 1, minWidth: 0 }}>
                <a href={`https://www.etsy.com/listing/${o.ad}`} target="_blank" rel="noreferrer" style={{ fontSize: 13, fontWeight: 700, color: C.ink, textDecoration: "none" }}>{o.title}</a>
                <div style={{ fontSize: 11.5, color: C.inkMid }}>Bought {o.bought || "?"} · ad clicked {o.click}{o.from ? ` from ${o.from}` : ""}{o.sold?.length && String(o.sold[0][0]) !== String(o.ad) ? ` · they bought: ${o.sold.map(s => s[1]).join(", ")}` : ""}</div>
              </div>
              <div style={{ fontSize: 15, fontWeight: 800, color: C.green }}>{usd(o.rev)}</div>
            </div>
          ))}
      </div>

      {/* Every listing */}
      <div style={card}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", marginBottom: 10 }}>
          <div style={{ ...eyebrow, marginRight: 6 }}>Listings · last {range} days</div>
          {chip("on", `On ads now (${onNow})`)}{chip("focus", `Focus set (${focusIds.size})`)}{chip("spent", "Anything spent")}{chip("offspent", "Off but spent")}{chip("all", "All with views")}
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search title or section" style={{ marginLeft: "auto", border: `1px solid ${C.border}`, borderRadius: 8, padding: "6px 10px", fontSize: mob ? 16 : 12.5, background: C.surface, color: C.ink, minWidth: 180 }} />
        </div>
        <div style={{ overflowX: "auto", maxHeight: 640, overflowY: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>{th(null, "Piece", false)}{th("price", "Price")}{th("views", "Views")}{th("clicks", "Clicks")}{th(null, "Click %")}{th("spend", "Spent")}{th("orders", "Orders")}{th(null, "Sales")}{th("roas", "Return")}</tr></thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.id}>
                  <td style={{ ...td, textAlign: "left", whiteSpace: "normal", minWidth: 260 }}>
                    <div style={{ display: "flex", gap: 9, alignItems: "center" }}>
                      {r.img ? <img src={r.img} alt="" loading="lazy" style={{ width: 40, height: 40, borderRadius: 7, objectFit: "cover", flexShrink: 0 }} /> : <div style={{ width: 40, height: 40, borderRadius: 7, background: C.card, flexShrink: 0 }} />}
                      <div style={{ minWidth: 0 }}>
                        <a href={`https://www.etsy.com/listing/${r.id}`} target="_blank" rel="noreferrer" style={{ color: C.ink, fontWeight: 700, textDecoration: "none", fontSize: 12.5 }}>{r.title}</a>
                        <div style={{ fontSize: 11, color: C.inkMid, display: "flex", gap: 6, flexWrap: "wrap", marginTop: 2 }}>
                          <span style={{ fontWeight: 800, color: r.on === 1 ? C.green : C.inkFaint }}>{r.on === 1 ? "● On ads" : r.scope === "sold_out" ? "Sold" : r.scope === "expired" ? "Expired" : r.scope === "inactive" ? "Inactive" : "○ Off"}</span>
                          {r.focus && <span style={{ color: C.gold, fontWeight: 800 }}>★ Focus</span>}
                          {r.stop === "stop" && <span style={{ color: C.red, fontWeight: 800 }}>⚠ Stop-loss reached</span>}
                          {r.stop === "near" && <span style={{ color: C.amber, fontWeight: 800 }}>Near stop-loss</span>}
                          {r.section && <span>{r.section}</span>}{r.loc && <span>📍 {r.loc}</span>}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td style={td}>{r.price ? inr(r.price) : "—"}</td>
                  <td style={td}>{num(r.imp)}</td>
                  <td style={td}>{num(r.clk)}</td>
                  <td style={{ ...td, color: C.inkMid }}>{r.imp ? ((r.clk / r.imp) * 100).toFixed(1) + "%" : "—"}</td>
                  <td style={{ ...td, fontWeight: 700 }}>{r.sp ? usd(r.sp) : "—"}</td>
                  <td style={{ ...td, fontWeight: 800, color: r.ord ? C.green : C.inkFaint }}>{r.ord || "—"}</td>
                  <td style={td}>{r.rev ? usd(r.rev) : "—"}</td>
                  <td style={{ ...td, fontWeight: 700, color: r.roas == null ? C.inkFaint : r.roas >= 3 ? C.green : r.roas >= 1.75 ? C.amber : C.red }}>{r.roas == null ? "—" : `${r.roas.toFixed(1)}×`}</td>
                </tr>
              ))}
              {!rows.length && <tr><td colSpan={9} style={{ ...td, textAlign: "left", color: C.inkMid }}>Nothing here for these {range} days.</td></tr>}
            </tbody>
          </table>
        </div>
        <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 8 }}>Return = ad sales per $1 spent (break-even about 1.75×). Stop-loss: a focus piece goes off at $35 spent or 80 clicks over 90 days with no order.</div>
      </div>

      {/* What the task changed, and the rules it runs by */}
      <div style={{ display: "flex", gap: 14, flexDirection: mob ? "column" : "row", alignItems: "flex-start" }}>
        <div style={{ ...card, flex: 2, minWidth: 0 }}>
          <div style={{ ...eyebrow, marginBottom: 8 }}>Ads switched on and off ({changes.length})</div>
          {changes.slice(0, moreLog ? 250 : 25).map((c, i) => (
            <div key={i} style={{ fontSize: 12.5, padding: "6px 0", borderTop: i ? `1px solid ${C.border}` : "none", display: "flex", gap: 8 }}>
              <span style={{ color: C.inkFaint, whiteSpace: "nowrap" }}>{c.date}</span>
              <b style={{ color: /^ON/.test(c.change) ? C.green : /^OFF/.test(c.change) ? C.red : C.ink, whiteSpace: "nowrap" }}>{c.change.length > 8 ? "Set" : c.change}</b>
              <span style={{ minWidth: 0 }}>
                {/^\d+$/.test(c.id) ? <a href={`https://www.etsy.com/listing/${c.id}`} target="_blank" rel="noreferrer" style={{ color: C.ink }}>{c.title}</a> : c.title}
                <span style={{ color: C.inkMid }}> · {RULE_WORDS[c.rule] || c.rule}{c.change.length > 8 ? ` · ${c.change}` : ""}</span>
                {c.numbers && <div style={{ fontSize: 11.5, color: C.inkFaint }}>{c.numbers}</div>}
              </span>
            </div>
          ))}
          {changes.length > 25 && <button onClick={() => setMoreLog(x => !x)} style={{ marginTop: 6, background: "none", border: "none", color: C.inkMid, textDecoration: "underline", cursor: "pointer", fontSize: 12 }}>{moreLog ? "Show fewer" : `Show all ${changes.length}`}</button>}
        </div>
        <div style={{ ...card, flex: 1, minWidth: 0 }}>
          <div style={{ ...eyebrow, marginBottom: 8 }}>The rules the daily check runs by</div>
          {(log.rules || []).map((r, i) => <div key={i} style={{ fontSize: 12.5, color: C.ink, padding: "5px 0", borderTop: i ? `1px solid ${C.border}` : "none" }}>{r}</div>)}
          <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 8 }}>Checked every day at 14:00. Nothing outside these rules changes without Sir's OK.</div>
        </div>
      </div>
    </div>
  );
}
