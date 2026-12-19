/* The Campaign draft's language versions (lib/campaignLang.js). Subscribers in
   Japan get the email in Japanese, everyone else the English. Here each line is
   translated once (and kept in the draft), shown beside the English to check
   and correct, and previewed. The Omnisend and Gmail sends read the result. */
import { useState, useEffect } from "react";
import { C, FI } from "./lmTheme.js";
import { LANGS, DDP_RE } from "../lib/campaignLang.js";
import { mailApi } from "./GmailSend.jsx";

export const missingOf = (strings, dict = {}) => strings.filter(s => !String(dict[s] || "").trim());

export default function CampaignLanguages({ strings, tr, setTr, on, setOn, onPreview, invalidate, showToast }) {
  const [counts, setCounts] = useState(null);
  const [busy, setBusy] = useState("");
  const [open, setOpen] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => { mailApi({ action: "gmail_campaign_audience", tags: [] }).then(d => setCounts(d.byLang || {})).catch(() => {}); }, []);

  const translate = async lang => {
    const todo = missingOf(strings, tr[lang]);
    if (!todo.length) return;
    setBusy(lang); setErr("");
    try {
      const { dict } = await mailApi({ action: "gmail_campaign_translate", lang, strings: todo });
      setTr(t => ({ ...t, [lang]: { ...(t[lang] || {}), ...dict } })); invalidate();
      setOpen(lang);
      showToast?.(`✓ ${todo.length} line${todo.length > 1 ? "s" : ""} translated — check them below`);
    } catch (e) { setErr(e.message); }
    setBusy("");
  };
  const edit = (lang, s, v) => { setTr(t => ({ ...t, [lang]: { ...(t[lang] || {}), [s]: v } })); invalidate(); };

  return (
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: 14, display: "grid", gap: 10 }}>
      <div>
        <div style={{ fontSize: 13, fontWeight: 700 }}>🌐 Languages</div>
        <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 3, lineHeight: 1.5 }}>
          Each subscriber's language comes from their country (or a .jp address). Anyone else gets the English. Both "Final — put it in Omnisend" and the Gmail send use the versions ticked here.
        </div>
      </div>
      {Object.entries(LANGS).map(([lang, L]) => {
        const dict = tr[lang] || {};
        const missing = missingOf(strings, dict);
        const ddp = strings.filter(s => DDP_RE.test(s));
        const n = counts?.[lang];
        return (
          <div key={lang} style={{ border: `1px solid ${on[lang] ? C.teal : C.border}`, borderRadius: 10, padding: 10, display: "grid", gap: 8, background: on[lang] ? C.tealBg : "transparent" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 700, cursor: "pointer", flex: 1, minWidth: 200 }}>
                <input type="checkbox" checked={!!on[lang]} onChange={e => { setOn(o => ({ ...o, [lang]: e.target.checked })); invalidate(); }} style={{ accentColor: C.teal }} />
                {L.flag} {L.label} version{n != null ? ` · ${n} subscriber${n === 1 ? "" : "s"}` : ""}
              </label>
              {on[lang] && <>
                <span style={{ fontSize: 11.5, fontWeight: 700, color: missing.length ? C.amber : C.green }}>{missing.length ? `${missing.length} line${missing.length > 1 ? "s" : ""} not translated` : "✓ all lines translated"}</span>
                {missing.length > 0 && <button type="button" disabled={!!busy} onClick={() => translate(lang)} style={{ background: C.ink, color: "#FAF0DC", border: "none", borderRadius: 7, padding: "6px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>{busy === lang ? "Translating…" : `Translate ${missing.length}`}</button>}
                <button type="button" onClick={() => setOpen(o => o === lang ? "" : lang)} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "6px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>{open === lang ? "Hide lines" : "Check lines"}</button>
                <button type="button" disabled={!!missing.length} onClick={() => onPreview(lang)} title={missing.length ? "Translate first" : ""} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "6px 12px", fontSize: 12, fontWeight: 700, cursor: missing.length ? "not-allowed" : "pointer", opacity: missing.length ? .5 : 1 }}>Preview {L.label}</button>
              </>}
            </div>
            {on[lang] && lang === "ja" && ddp.length > 0 && (
              <div style={{ fontSize: 11.5, color: C.red, lineHeight: 1.5 }}>⚠ {ddp.length === 1 ? "This line promises" : "These lines promise"} duties or taxes paid, which the Japanese store doesn't claim — change the Japanese below: {ddp.map(s => `"${s.slice(0, 60)}"`).join(", ")}</div>
            )}
            {on[lang] && open === lang && (
              <div style={{ display: "grid", gap: 6, maxHeight: 460, overflowY: "auto", paddingRight: 4 }}>
                {strings.map(s => (
                  <div key={s} style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1fr)", gap: 8, alignItems: "start" }}>
                    <div style={{ fontSize: 12, color: C.inkMid, whiteSpace: "pre-wrap", padding: "6px 0", borderTop: `1px solid ${C.border}` }}>{s}</div>
                    <textarea value={dict[s] || ""} onChange={e => edit(lang, s, e.target.value)} rows={Math.min(6, Math.max(1, Math.ceil(s.length / 48) + (s.split("\n").length - 1)))}
                      placeholder="Not translated yet" style={{ ...FI(), fontSize: 12.5, fontFamily: "inherit", resize: "vertical", borderColor: DDP_RE.test(s) ? C.red : undefined }} />
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
      {err && <div style={{ fontSize: 12, color: C.red }}>{err}</div>}
    </div>
  );
}
