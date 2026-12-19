/* Mailing list — campaigns built from ERP listings and sent from our own Gmail
   (team@eartheditions.co), and the list they go to (mail-contacts-v1). */
import { useState, useEffect } from "react";
import { C, mob } from "./lmTheme.js";
import { loadK, loadKFresh, deleteItemK } from "./utils.js";
import CampaignComposer, { CAMPAIGN_DRAFTS_KEY } from "./CampaignComposer.jsx";
import GmailListTab from "./GmailListTab.jsx";

const LIST_KEY = "ng-listings-v1";
const FONT = "-apple-system,'SF Pro Display','Figtree',system-ui,sans-serif";
const SERIF = "'Cormorant Garamond',Georgia,serif";
const fmtDate = v => {
  if (!v) return "—";
  const d = new Date(v);
  return isNaN(d) ? "—" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
};

export default function MailingApp({ onHome }) {
  const [tab, setTab] = useState("campaigns");
  const [listings, setListings] = useState([]);
  const [composerOpen, setComposerOpen] = useState(false);
  const [openDraft, setOpenDraft] = useState(null); // an ERP draft being edited
  const [drafts, setDrafts] = useState(null);
  const loadDrafts = () => loadKFresh(CAMPAIGN_DRAFTS_KEY).then(v => setDrafts(Array.isArray(v) ? v : [])).catch(() => setDrafts([]));
  const [toast, setToast] = useState("");
  const showToast = (m, ms = 3200) => { setToast(m); setTimeout(() => setToast(""), ms); };
  useEffect(() => {
    loadDrafts();
    loadK(LIST_KEY).then(l => setListings(Array.isArray(l) ? l : [])).catch(() => {});
  }, []);

  const TABS = [["campaigns", "📣", "Campaigns"], ["list", "📬", "List & sends"]];
  const openCount = (drafts || []).filter(d => d.status !== "sent").length;

  return (
    <div style={{ minHeight: "100vh", background: C.bg, fontFamily: FONT, color: C.ink }}>
      {toast && <div style={{ position: "fixed", bottom: 22, right: 22, zIndex: 1200, background: C.ink, color: "#fff", padding: "10px 18px", borderRadius: 6, fontSize: 12, boxShadow: "var(--e-2)", display: "flex", alignItems: "center", gap: 8 }}>{toast}</div>}

      <div style={{ position: "sticky", top: 0, zIndex: 100, background: C.surface, borderBottom: `1px solid ${C.border}` }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, padding: mob() ? "10px 14px" : "11px 28px" }}>
          <button onClick={onHome}
            style={{ background: "none", border: "none", cursor: "pointer", color: C.inkMid, fontFamily: "inherit",
              fontSize: 13, padding: "0 12px 0 0", borderRight: `1px solid ${C.border}` }}>← Home</button>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontFamily: SERIF, fontSize: 20, fontWeight: 700, lineHeight: 1 }}>Mailing list</div>
            <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 1 }}>Campaigns from our Gmail, and who gets them</div>
          </div>
          <div style={{ flex: 1 }} />
          <button onClick={() => { setOpenDraft(null); setComposerOpen(true); }}
            style={{ background: C.ink, color: "#FAF0DC", border: "none", borderRadius: 7, padding: "8px 18px", fontSize: 13, fontWeight: 700, fontFamily: "inherit", cursor: "pointer" }}>
            📣 {mob() ? "" : "New campaign"}
          </button>
        </div>
        <div style={{ display: "flex", alignItems: "center", overflowX: "auto", padding: mob() ? "0 10px" : "0 28px" }}>
          {TABS.map(([k, icon, label]) => (
            <button key={k} onClick={() => setTab(k)} style={{
              display: "flex", alignItems: "center", gap: 6, marginBottom: -1,
              border: "none", background: "none", cursor: "pointer", fontFamily: "inherit",
              padding: "11px 14px", fontSize: 13, fontWeight: tab === k ? 700 : 400, whiteSpace: "nowrap",
              color: tab === k ? C.ink : C.inkMid,
              borderBottom: `2.5px solid ${tab === k ? C.gold : "transparent"}`,
            }}><span style={{ fontSize: 14 }}>{icon}</span>{label}</button>
          ))}
        </div>
      </div>

      <div style={{ padding: mob() ? 14 : "24px 28px", maxWidth: 1100, margin: "0 auto" }}>
        {tab === "campaigns" && <>
          <ErpDrafts drafts={drafts || []} onOpen={d => { setOpenDraft(d); setComposerOpen(true); }}
            onDelete={async d => { if (!window.confirm(`Delete the draft "${d.subject || d.name}"?`)) return; await deleteItemK(CAMPAIGN_DRAFTS_KEY, d.id).catch(e => showToast(`Not deleted: ${e.message}`)); loadDrafts(); }} />
          {drafts && !openCount && (
            <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: "18px 16px", fontSize: 13, color: C.inkMid }}>
              No drafts open. Start one with <strong>New campaign</strong>; sent campaigns, their stats and replies are on <button onClick={() => setTab("list")} style={{ border: "none", background: "none", color: C.teal, cursor: "pointer", padding: 0, fontSize: 13, fontFamily: "inherit" }}>List & sends</button>.
            </div>
          )}
        </>}
        {tab === "list" && <GmailListTab showToast={showToast} />}
      </div>

      {composerOpen && <CampaignComposer key={openDraft?.id || "new"} draft={openDraft} listings={listings} showToast={showToast} onClose={() => { setComposerOpen(false); setOpenDraft(null); loadDrafts(); }} />}
    </div>
  );
}

/* ── Drafts kept in the ERP ───────────────────────────────────────────────────
   A campaign is worked on here and saved as it goes, then sent from our Gmail.
   Sent ones drop off this list. */
function ErpDrafts({ drafts, onOpen, onDelete }) {
  const open = drafts.filter(d => d.status !== "sent").sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  if (!open.length) return null;
  return (
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: "14px 16px", marginBottom: 18 }}>
      <div style={{ fontSize: 12, fontWeight: 700, color: C.inkMid, textTransform: "uppercase", letterSpacing: .6, marginBottom: 8 }}>Drafts in the ERP · {open.length}</div>
      {open.map(d => (
        <div key={d.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "9px 0", borderTop: `1px solid ${C.border}`, flexWrap: mob() ? "wrap" : "nowrap" }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{d.subject || d.name}</div>
            <div style={{ fontSize: 11.5, color: C.inkFaint }}>{d.count || 0} picked · saved {fmtDate(d.updatedAt)} {d.updatedAt ? new Date(d.updatedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : ""}</div>
          </div>
          <button onClick={() => onOpen(d)} style={{ background: C.ink, color: "#FAF0DC", border: "none", borderRadius: 7, padding: "7px 14px", fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>Open & edit</button>
          <button onClick={() => onDelete(d)} style={{ background: "transparent", color: C.red, border: `1px solid ${C.border}`, borderRadius: 7, padding: "7px 12px", fontSize: 12, cursor: "pointer", fontFamily: "inherit" }}>Delete</button>
        </div>
      ))}
    </div>
  );
}
