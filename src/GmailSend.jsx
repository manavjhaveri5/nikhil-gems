/* Campaigns from our own Gmail (team@eartheditions.co). The server side is lib/mailList.js: one email per person, with
   unsubscribe headers, sent through the Gmail bridge a small batch at a time.
   The open page paces the batches; closed, the 15-minute server job
   (driveSends) carries on at the same pace, so a send finishes either way.
   Only Pause (or the daily limit) stops it; Resume is on the Gmail list tab. */
import { useState, useEffect, useRef } from "react";
import { C, FI, mob } from "./lmTheme.js";

export const mailApi = async payload => {
  const r = await fetch("/api/mail", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(d.error || `Request failed (${r.status})`);
  return d;
};
const sleep = ms => new Promise(ok => setTimeout(ok, ms));
const GAP = 20_000; // fallback; the server says how long to wait for each style

/* Runs a send batch by batch until it finishes, pauses or is stopped. */
export function useGmailRunner({ onProgress, onDone, onError }) {
  const [running, setRunning] = useState("");
  // "pause" = Sir pressed Pause; "leave" = the page closed, and the server carries on.
  const stop = useRef("");
  useEffect(() => () => { stop.current = stop.current || "leave"; }, []);
  const halt = async id => {
    if (stop.current === "pause") onProgress?.(await mailApi({ action: "gmail_campaign_status", id, status: "paused" }));
  };
  const run = async id => {
    stop.current = ""; setRunning(id);
    try {
      for (;;) {
        // A phone that locks or drops signal fails the check ("Load failed"); the
        // server keeps sending regardless, so retry quietly before giving up.
        let p, miss = 0;
        for (;;) {
          try { p = await mailApi({ action: "gmail_campaign_batch", id, start: true }); break; }
          catch (e) {
            if (++miss >= 6 || stop.current) throw new Error("Lost connection. The server keeps sending; reopen this page to see the count.");
            await sleep(10_000);
          }
        }
        onProgress?.(p);
        if (["done", "paused", "cancelled"].includes(p.status)) { if (p.status === "done") onDone?.(id, p); break; }
        if (stop.current) { await halt(id); break; }
        await sleep(p.busy ? 15_000 : (p.waitMs || GAP));
        if (stop.current) { await halt(id); break; }
      }
    } catch (e) { onError?.(e); }
    finally { setRunning(""); }
  };
  return { running, run, stop: () => { stop.current = "pause"; } };
}

export function ProgressBar({ p }) {
  if (!p) return null;
  const done = p.sent + p.failed + p.skipped, pct = p.total ? Math.round(done / p.total * 100) : 0;
  return (
    <div style={{ display: "grid", gap: 5 }}>
      <div style={{ height: 8, background: C.card, borderRadius: 5, overflow: "hidden", border: `1px solid ${C.border}` }}>
        <div style={{ width: `${pct}%`, height: "100%", background: p.status === "paused" ? C.amber : C.teal, transition: "width .4s" }} />
      </div>
      <div style={{ fontSize: 11.5, color: C.inkMid }}>
        {p.sent} of {p.total} sent{p.failed ? ` · ${p.failed} failed` : ""}{p.skipped ? ` · ${p.skipped} skipped (unsubscribed since)` : ""}
        {p.status === "done" ? " · finished ✓" : p.status === "paused" ? ` · paused${p.pausedWhy ? ` — ${p.pausedWhy}` : ""}` : ""}
      </div>
    </div>
  );
}

/* The list's tags, folded into a few audiences that mean something (Sir, 19
   Dec: the raw tags were too confusing). Picking one picks every tag in it;
   anything not in a group is under "Other tags". */
const GROUPS = [
  ["everyone", "👥 Everyone", null],
  ["active", "✅ Active buyers", /^(active|seg:active)$/],
  ["trade", "🏷 Trade site buyers", /^(trade|approved|trade-prospect|wholesale-outreach)$/],
  ["japan", "🇯🇵 Japan", /^(japan|country-jp|lang-ja)$/],
  ["shows", "🎪 Met at shows", /^(show-customer|(denver|tucson|tima|munich|image|ikebukuro)-\d{4}|.*-show)$/],
  ["site", "🌐 Website sign-ups", /^(form_subscriber|source: form|newsletter|popup|welcome_discount|source: shopify|store)$/],
  ["engaged", "👆 Clicked or replied before", /^(clicked|replied)$/],
  ["inactive", "💤 Inactive", /^(inactive|seg:inactive)$/],
];
const IMPORT_RE = /^(source: manual import|imported from file.*|broadcast list|seg:imported.*)$/;
const tagLabel = t => t.startsWith("seg:") ? `${t.slice(4)} (old segment)` : t === "replied" ? "💬 replied before" : t === "clicked" ? "👆 clicked before" : t;
const NOTE = "A few new pieces came in this week and I picked out the ones I thought you'd like.\n\nEach one is a single piece, so once it's gone it's gone.";
const STYLES = [
  ["personal", "✉️ Personal note", "Looks like an email typed in Gmail: Hi [name], a short note, small photos, your signature. Best for the inbox and for replies."],
  ["catalogue", "🗞 Designed catalogue", "The designed email above, as built. Gmail usually files it under Promotions."],
];

export default function GmailSend({ payload, subject, preheader, senderName, draftId, testTo, setTestTo, onDone, showToast, ready, onFields, variants, langMissing = [] }) {
  const [summary, setSummary] = useState(null);
  const [tags, setTags] = useState(() => new Set());
  const [count, setCount] = useState(null);
  const [sendId, setSendId] = useState("");
  const [sig, setSig] = useState("");
  const [tested, setTested] = useState(false);
  const [prog, setProg] = useState(null);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [style, setStyle] = useState("personal");
  const [note, setNote] = useState(NOTE);
  const [ask, setAsk] = useState("If any of these are right for you, just reply to this email and I'll send more photos, a video or a price.");
  const [signoff, setSignoff] = useState(`Warm regards,\n${senderName || "Nikhil Gems"}`);
  const [preview, setPreview] = useState("");
  const m = mob();
  const personal = style === "personal";
  const extra = () => personal ? { style, note, ask, signoff } : { style };
  const [byLang, setByLang] = useState(null);
  // The note's words go into the language versions' translation too.
  useEffect(() => { onFields?.(personal ? { note, ask, signoff } : {}); }, [personal, note, ask, signoff]);

  useEffect(() => {
    mailApi({ action: "gmail_list_summary" }).then(s => {
      setSummary(s);
      if (s.tags?.["seg:active"] || s.tags?.active) setTags(new Set(Object.keys(s.tags || {}).filter(t => /^(active|seg:active)$/.test(t))));
    }).catch(e => setErr(e.message));
  }, []);
  // How many people each audience reaches (anyone in any of its tags).
  const [groupCounts, setGroupCounts] = useState({});
  const [moreTags, setMoreTags] = useState(false);
  const groupTags = re => Object.keys(summary?.tags || {}).filter(t => re.test(t));
  useEffect(() => {
    if (!summary) return;
    GROUPS.filter(g => g[2]).forEach(([k, , re]) => {
      const ts = groupTags(re);
      if (!ts.length) return setGroupCounts(c => ({ ...c, [k]: 0 }));
      mailApi({ action: "gmail_campaign_audience", tags: ts }).then(d => setGroupCounts(c => ({ ...c, [k]: d.count }))).catch(() => {});
    });
  }, [summary]);
  useEffect(() => {
    if (!summary) return;
    mailApi({ action: "gmail_campaign_audience", tags: [...tags] }).then(d => setCount(d.count)).catch(() => setCount(null));
  }, [summary, tags]);

  const nowSig = JSON.stringify([payload(), subject, preheader, senderName, [...tags].sort(), extra(), variants?.(extra()) || {}]);
  const stale = sendId && sig !== nowSig && !prog;
  const { running, run, stop } = useGmailRunner({
    onProgress: setProg,
    onDone: id => { showToast?.("📬 Sent from Gmail"); onDone?.(id); },
    onError: e => setErr(e.message),
  });

  const create = async () => {
    setBusy("create"); setErr("");
    try {
      if (langMissing.length) throw new Error(`Translate the ${langMissing.join(", ")} version first (Languages, above) — or untick it`);
      const d = await mailApi({ action: "gmail_campaign_create", ...payload(), ...extra(), subject, preheader, senderName, tags: [...tags], draftId, variants: variants?.(extra()) || {} });
      setSendId(d.id); setSig(nowSig); setTested(false); setProg(null); setByLang(d.byLang || null);
      const split = d.byLang && Object.keys(d.byLang).length > 1 ? ` (${Object.entries(d.byLang).map(([l, n]) => `${n} ${l === "en" ? "English" : l === "ja" ? "Japanese" : l}`).join(", ")})` : "";
      showToast?.(`✓ Ready for ${d.total} people${split} — send yourself a test`);
    } catch (e) { setErr(e.message); } finally { setBusy(""); }
  };
  const test = async () => {
    setBusy("test"); setErr("");
    try { await mailApi({ action: "gmail_campaign_test", id: sendId, to: testTo }); setTested(true); showToast?.(`✓ Gmail test sent to ${testTo}${byLang && Object.keys(byLang).length > 1 ? " — one per language" : ""}`); }
    catch (e) { setErr(e.message); } finally { setBusy(""); }
  };
  const showPreview = async () => {
    if (preview) { setPreview(""); return; }
    try { const d = await mailApi({ action: "gmail_campaign_preview", ...payload(), ...extra() }); setPreview(d.html); }
    catch (e) { setErr(e.message); }
  };
  const send = async () => {
    const n = count ?? "the list";
    if (!window.confirm(`Send "${subject}" from ${summary?.from || "Gmail"} to ${n} people?\n\nOne email each, ${personal ? "6 every 30 seconds" : "12 every 20 seconds"}, the people who reply and click most going first. Keep this window open until it finishes (pausing is safe — it resumes from the Gmail list tab).`)) return;
    if (window.prompt("Type SEND to confirm:") !== "SEND") { showToast?.("Cancelled — nothing sent"); return; }
    setErr(""); run(sendId);
  };

  const pill = on => ({ background: on ? C.teal : C.card, color: on ? "#fff" : C.ink, border: `1px solid ${on ? C.teal : C.border}`, borderRadius: 20, padding: "5px 12px", fontSize: 11, fontWeight: 700, cursor: "pointer" });
  const btn = (bg, fg, bd, on = true) => ({ background: on ? bg : C.card, color: on ? fg : C.inkFaint, border: `1px solid ${on ? bd : C.border}`, borderRadius: 9, padding: "10px 16px", fontSize: 12.5, fontWeight: 700, cursor: on ? "pointer" : "not-allowed" });
  const tagList = Object.entries(summary?.tags || {}).sort((a, b) => b[1] - a[1]);

  return (
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: m ? 11 : 14, display: "grid", gap: 10 }}>
      <div>
        <div style={{ fontSize: 13, fontWeight: 700 }}>📬 Or send from our Gmail <span style={{ fontWeight: 400, color: C.inkFaint }}>— {summary?.from || "team@eartheditions.co"}, free</span></div>
        <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 3, lineHeight: 1.5 }}>
          One email per person from the real mailbox, so replies come back to it. Unsubscribes and bounces are taken off the list automatically.
          {summary && <> List: {summary.counts.subscribed} subscribed{summary.counts.unsubscribed ? ` · ${summary.counts.unsubscribed} unsubscribed` : ""}{summary.counts.bounced ? ` · ${summary.counts.bounced} bounced` : ""}.</>}
          {summary && !summary.total && <strong style={{ color: C.amber }}> The list is empty — add people on the List & sends tab first.</strong>}
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: m ? "1fr" : "1fr 1fr", gap: 8 }}>
        {STYLES.map(([k, l, d]) => (
          <button key={k} type="button" disabled={!!running} onClick={() => setStyle(k)} style={{ textAlign: "left", background: style === k ? C.tealBg : C.card, border: `1.5px solid ${style === k ? C.teal : C.border}`, borderRadius: 10, padding: "9px 11px", cursor: "pointer", color: C.ink }}>
            <div style={{ fontSize: 12.5, fontWeight: 700 }}>{l}</div>
            <div style={{ fontSize: 10.5, color: C.inkFaint, marginTop: 2, lineHeight: 1.45 }}>{d}</div>
          </button>
        ))}
      </div>
      {personal && (
        <div style={{ display: "grid", gap: 6 }}>
          <div style={{ fontSize: 11, color: C.inkFaint }}>Starts with "Hi [their first name]," (or "Hi there,"). Put <code>[[first_name]]</code> in the subject to use it there too. The first 4 products get a small photo, the rest are listed as links.</div>
          <textarea value={note} onChange={e => setNote(e.target.value)} rows={4} placeholder="The short note, in your own words" style={{ ...FI(), fontFamily: "inherit", resize: "vertical" }} />
          <input value={ask} onChange={e => setAsk(e.target.value)} placeholder="What to reply about" style={FI()} />
          <div style={{ display: "flex", gap: 8, alignItems: "flex-start", flexWrap: "wrap" }}>
            <textarea value={signoff} onChange={e => setSignoff(e.target.value)} rows={2} placeholder="Signature" style={{ ...FI(), fontFamily: "inherit", width: m ? "100%" : 260, resize: "vertical" }} />
            <button type="button" onClick={showPreview} style={btn(C.card, C.ink, C.border)}>{preview ? "Hide preview" : "Preview the note"}</button>
          </div>
          {preview && <iframe title="Personal note preview" srcDoc={preview} style={{ width: "100%", height: 520, border: `1px solid ${C.border}`, borderRadius: 8, background: "#fff" }} />}
        </div>
      )}

      {tagList.length > 0 && (
        <div>
          <div style={{ fontSize: 9.5, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .6, marginBottom: 4 }}>
            Who gets it{count != null ? ` · ${count} people` : ""}{tags.size ? " (anyone in any picked group)" : ""}
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {GROUPS.map(([k, label, re]) => {
              if (!re) return <button key={k} type="button" disabled={!!running} onClick={() => setTags(new Set())} style={pill(!tags.size)}>{label} · {summary?.counts?.subscribed ?? "…"}</button>;
              const ts = groupTags(re);
              if (!ts.length) return null;
              const on = ts.every(t => tags.has(t));
              return <button key={k} type="button" disabled={!!running} onClick={() => setTags(p => { const s = new Set(p); ts.forEach(t => on ? s.delete(t) : s.add(t)); return s; })} style={pill(on)}>{label}{groupCounts[k] != null ? ` · ${groupCounts[k]}` : ""}</button>;
            })}
          </div>
          {(() => {
            const grouped = new Set(GROUPS.filter(g => g[2]).flatMap(g => groupTags(g[2])));
            const other = tagList.filter(([t]) => !grouped.has(t) && !IMPORT_RE.test(t));
            const loose = [...tags].filter(t => !grouped.has(t));
            return (other.length > 0 || loose.length > 0) && <div style={{ marginTop: 6 }}>
              <button type="button" onClick={() => setMoreTags(v => !v)} style={{ background: "none", border: "none", padding: 0, fontSize: 11, color: C.inkFaint, cursor: "pointer", textDecoration: "underline", fontFamily: "inherit" }}>{moreTags ? "Hide other tags" : `Other tags (${other.length})${loose.length ? ` · ${loose.length} picked` : ""}`}</button>
              {moreTags && <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
                {other.map(([t, n]) => <button key={t} type="button" disabled={!!running} onClick={() => setTags(p => { const s = new Set(p); s.has(t) ? s.delete(t) : s.add(t); return s; })} style={pill(tags.has(t))}>{tagLabel(t)} · {n}</button>)}
              </div>}
            </div>;
          })()}
        </div>
      )}

      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <button onClick={create} disabled={!ready || !!busy || !!running || !count} style={btn(C.ink, "#FAF0DC", C.ink, ready && !!count && !running)}>
          {busy === "create" ? "Preparing…" : sendId && !stale ? "Prepared ✓ — prepare again" : stale ? "Edited — prepare again" : `Prepare for ${count ?? "…"} people`}
        </button>
        {sendId && !stale && <>
          <input value={testTo} onChange={e => setTestTo(e.target.value)} placeholder="you@example.com" style={{ ...FI(), width: m ? "100%" : 190 }} />
          <button onClick={test} disabled={!testTo || !!busy || !!running} style={btn(C.tealBg, C.teal, C.teal, !!testTo && !running)}>{busy === "test" ? "Sending…" : "Send Gmail test"}</button>
          <div style={{ flex: 1 }} />
          {running
            ? <button onClick={stop} style={btn(C.amberBg, C.amber, C.amber)}>Pause</button>
            : prog?.status !== "done" && <button onClick={send} disabled={!tested || !!busy} title={tested ? "" : "Send yourself a test first"} style={btn(C.red, "#fff", C.red, tested)}>{prog?.status === "paused" ? "Resume →" : `Send from Gmail to ${count ?? "…"} →`}</button>}
        </>}
      </div>
      {prog && <ProgressBar p={prog} />}
      {running && <div style={{ fontSize: 11, color: C.amber }}>Sending. You can close this window: the server carries on every 15 minutes at the same pace (faster while it's open). Pause stops it.</div>}
      {err && <div style={{ fontSize: 12, color: C.red }}>{err}</div>}
    </div>
  );
}
