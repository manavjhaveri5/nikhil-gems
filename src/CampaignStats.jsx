/* The stats log for one Gmail campaign (api/mail gmail_campaign_stats,
   lib/mailStats.js): totals, which links were clicked, and one row per person. */
import { useState, useEffect } from "react";
import { C } from "./lmTheme.js";
import { mailApi } from "./GmailSend.jsx";

const fmt = v => {
  const d = new Date(v);
  return !v || isNaN(d) ? "" : `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
};
const FILTERS = [["all", "Everyone"], ["opened", "Opened"], ["clicked", "Clicked"], ["replied", "Replied"], ["not", "Didn't open"], ["gone", "Unsubscribed / bounced"]];

export default function CampaignStats({ id }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  const [f, setF] = useState("all");
  const [q, setQ] = useState("");
  const load = () => mailApi({ action: "gmail_campaign_stats", id }).then(setD).catch(e => setErr(e.message));
  useEffect(() => { load(); }, [id]);
  if (err) return <div style={{ fontSize: 12, color: C.red }}>{err}</div>;
  if (!d) return <div style={{ fontSize: 12, color: C.inkFaint }}>Loading stats…</div>;
  const t = d.totals;
  const tile = (label, value, sub) => (
    <div style={{ background: C.card, borderRadius: 8, padding: "8px 10px", minWidth: 92 }}>
      <div style={{ fontSize: 18, fontWeight: 700 }}>{value}</div>
      <div style={{ fontSize: 11, color: C.inkMid }}>{label}{sub ? <span style={{ color: C.inkFaint }}> · {sub}</span> : null}</div>
    </div>
  );
  const ql = q.trim().toLowerCase();
  const rows = d.people.filter(p =>
    (f === "all" || (f === "opened" && p.openedAt) || (f === "clicked" && p.clicks) || (f === "replied" && p.reply)
      || (f === "not" && p.sentAt && !p.openedAt && !p.clicks && !p.reply) || (f === "gone" && (p.unsub || p.bounced)))
    && (!ql || p.email.includes(ql) || (p.clicked || []).some(x => x.toLowerCase().includes(ql))));
  const chip = on => ({ fontSize: 11.5, padding: "3px 10px", borderRadius: 999, border: `1px solid ${on ? C.teal : C.border}`, background: on ? C.tealBg : "transparent", color: on ? C.teal : C.inkMid, cursor: "pointer" });
  return (
    <div style={{ display: "grid", gap: 12, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {tile("sent", t.sent, t.audience !== t.sent ? `of ${t.audience}` : "")}
        {tile("opened", t.opensTracked ? t.opened : "—", t.opensTracked ? `${t.openRate}%` : "not tracked")}
        {tile("clicked", t.clicked, `${t.clickRate}% · ${t.clicks} clicks`)}
        {tile("replied", t.replies, t.interested ? `${t.interested} interested` : "")}
        {tile("unsubscribed", t.unsubs)}
        {tile("bounced", t.bounces)}
        {t.failed > 0 && tile("failed", t.failed)}
        {t.linkVisitors > 0 && tile("new shops via link", t.linkVisitors, t.linkClicked ? `${t.linkClicked} clicked` : "")}
      </div>
      <div style={{ fontSize: 11, color: C.inkFaint }}>
        {t.opensTracked ? "Opens are approximate: iPhones load every email on arrival, and people who block pictures never show. Clicks and replies are exact." : "Opens are only counted for sends from 19 Dec onwards."}
        {" "}<button onClick={load} style={{ fontSize: 11, border: "none", background: "none", color: C.teal, cursor: "pointer", padding: 0 }}>Refresh</button>
      </div>

      {d.links.length > 0 && (
        <div>
          <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>What they clicked</div>
          <div style={{ display: "grid", gap: 3 }}>
            {d.links.map(l => (
              <div key={l.url} style={{ display: "flex", gap: 8, fontSize: 12, alignItems: "baseline" }}>
                <span style={{ minWidth: 70, color: C.inkMid }}>{l.people} {l.people === 1 ? "person" : "people"}</span>
                <a href={l.url} target="_blank" rel="noreferrer" style={{ color: C.ink, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{l.title}</a>
                <span style={{ color: C.inkFaint }}>{l.clicks} clicks</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div>
        <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>Who did what</div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
          {FILTERS.map(([k, label]) => <button key={k} onClick={() => setF(k)} style={chip(f === k)}>{label}</button>)}
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search email or piece" style={{ fontSize: 12, padding: "3px 8px", border: `1px solid ${C.border}`, borderRadius: 6, minWidth: 150 }} />
        </div>
        <div style={{ fontSize: 11, color: C.inkFaint, marginBottom: 4 }}>{rows.length} people</div>
        <div style={{ maxHeight: 420, overflowY: "auto", display: "grid", gap: 4 }}>
          {rows.slice(0, 500).map(p => (
            <div key={p.email} style={{ background: C.card, borderRadius: 6, padding: "6px 9px", fontSize: 12 }}>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "baseline" }}>
                <strong style={{ flex: 1, minWidth: 160, wordBreak: "break-all" }}>{p.email}</strong>
                {p.openedAt && <span title={`first opened ${fmt(p.openedAt)}`}>👁 {p.opens > 1 ? `${p.opens}×` : "opened"}</span>}
                {p.clicks > 0 && <span>👆 {p.clicks}</span>}
                {p.reply && <span>💬 {p.reply.kind === "auto" ? "auto-reply" : p.reply.kind === "interested" ? "🔥 interested" : p.reply.kind === "no" ? "said no" : "replied"}</span>}
                {p.unsub && <span style={{ color: C.red }}>unsubscribed</span>}
                {p.bounced && <span style={{ color: C.red }}>bounced</span>}
                {p.failed && <span style={{ color: C.red }} title={p.failed}>failed</span>}
                {p.fromLink ? <span style={{ color: C.teal }}>new shop, from a follow-up link</span>
                  : !p.sentAt && !p.failed && <span style={{ color: C.inkFaint }}>not sent yet</span>}
              </div>
              {p.clicked?.length > 0 && <div style={{ color: C.inkMid, marginTop: 2 }}>Clicked: {p.clicked.join(" · ")}</div>}
              {p.reply && p.reply.kind !== "auto" && (
                <a href={p.reply.url} target="_blank" rel="noreferrer" style={{ display: "block", color: C.inkMid, marginTop: 2, textDecoration: "none" }}>“{p.reply.snippet}”</a>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
