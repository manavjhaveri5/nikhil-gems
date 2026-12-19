import GmailSend from "./GmailSend.jsx";
import CampaignLanguages, { missingOf } from "./CampaignLanguages.jsx";
import { LANGS, stringsOf, translatedPayload } from "../lib/campaignLang.js";
import { useState, useEffect, useMemo } from "react";
import { C, mob, FI } from "./lmTheme.js";
import { loadK, loadKFresh, saveK as saveKV, upsertItemK, upsertVersionedItemK, uid } from "./utils.js";
import { EARTH_LOGO_URL, KEYS } from "./constants.js";
import { loadLiveTrade, setTradePrice, TRADE_SITE } from "./TradeSiteApp.jsx";
import { loadStoreFacts, loadStoreProduct, publishListingToStore } from "./StoreApp.jsx";
import { loadSent, recordSent, buildSentIndex, sentFor, normUrl, backfillSent } from "./campaignSent.js";
import { simpleName, TRADE_QTY_RE } from "./listingChannels.js";
import LotsPanel, { loadLots, saveLots, lotToProduct, videoToYoutube, posterFromVideo, makePoster, youtubeId } from "./CampaignLots.jsx";
// A stored video sent to YouTube for a mailer, kept so it goes up once: { [stored url]: { url, poster } }.
const CAMPAIGN_VIDEOS_KEY = "ng-campaign-videos-v1";
/* Campaigns are drafted in the ERP: the whole composer is saved here as you
   work ({ id, name, subject, count, updatedAt, status: draft | sent,
   omnisendId, state }), reopened from the Omnisend page, and only goes to
   Omnisend at the final step. */
export const CAMPAIGN_DRAFTS_KEY = "ng-campaign-drafts-v1";

const STORE_SITE = "https://eartheditions.co";

/* Listings live in the one store the Listing Manager writes; a send stamps the
   pieces it went out with, so the next mailer can see what has already been
   shown to the list. */
const LIST_KEY = "ng-listings-v1";

/* Campaign composer — shared by the Omnisend module (primary home) and the
   Listing Manager's contextual "Campaign" button, so both drive one implementation.
   Campaigns are only ever created as drafts here; sending is a separate, confirmed
   action because a blast to the subscriber list cannot be undone. */
/* The list has run to the same two conventions for months: a shouted subject
   carrying the send date, and an internal name that is just the date written
   plainly. Both are derived rather than typed, so a new campaign starts correct. */
const MONTHS = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
const _today = new Date();
const MAILER_DATE = `${_today.getDate()} ${MONTHS[_today.getMonth()]} ${_today.getFullYear()}`;
const ordinal = d => d + (d > 3 && d < 21 ? "th" : ["th", "st", "nd", "rd"][d % 10] || "th");
const CAMPAIGN_NAME = `${ordinal(_today.getDate())} ${MONTHS[_today.getMonth()][0]}${MONTHS[_today.getMonth()].slice(1).toLowerCase()} ${_today.getFullYear()}`;

/* The five things a card actually says. Everything else about the card is a
   design decision that belongs to the whole mailer, not to one product. */
const OVERRIDABLE = [
  { key: "title", label: "Card title", wide: true },
  { key: "meta", label: "Meta line", wide: true, hideKey: "hideMeta", hideLabel: "Print the detail line on this card" },
  { key: "price", label: "Price as printed", hideKey: "hidePrice", hideLabel: "Print the price on this card" },
  { key: "url", label: "Link" },
];

/* A row's prices where they live, each shown as it stands and saved where it
   belongs; only the ones changed are written. `fields` come from the composer:
   { k, label, unit, value, note, blocked } or { info } for a line of text. */
function PriceEditor({ fields, busy, err, onSave, onCancel }) {
  const start = f => (f.value ? String(f.value) : "");
  const [vals, setVals] = useState(() => Object.fromEntries(fields.filter(f => f.k).map(f => [f.k, start(f)])));
  const [bad, setBad] = useState("");
  const save = () => {
    const ch = {};
    for (const f of fields) {
      if (!f.k || f.blocked || vals[f.k] === start(f)) continue;
      const v = vals[f.k] === "" ? 0 : Math.round(+vals[f.k] * 100) / 100;
      if (!(v >= 0)) { setBad(`${f.label}: type a price`); return; }
      ch[f.k] = v;
    }
    if (!Object.keys(ch).length) { onCancel(); return; }
    setBad(""); onSave(ch);
  };
  const first = fields.find(f => f.k && !f.blocked)?.k;
  return (
    <div style={{ padding: "0 8px 10px 51px", display: "grid", gap: 8 }}>
      {fields.map((f, i) => f.info ? <div key={`i${i}`} style={{ fontSize: 10.5, color: C.inkFaint, lineHeight: 1.45 }}>{f.info}</div> : (
        <div key={f.k}>
          <div style={{ fontSize: 10.5, fontWeight: 700, color: C.inkMid, marginBottom: 3 }}>{f.label} <span style={{ fontWeight: 500, color: C.inkFaint }}>· USD{f.unit ? ` per ${f.unit}` : ""}</span></div>
          {f.blocked ? <div style={{ fontSize: 11, color: C.inkMid, lineHeight: 1.45 }}>{f.blocked}</div> : <>
            <input type="number" min="0" step="0.01" autoFocus={f.k === first} value={vals[f.k]} placeholder="no price"
              onChange={e => { const v = e.target.value; setVals(o => ({ ...o, [f.k]: v })); setBad(""); }}
              onKeyDown={e => { if (e.key === "Enter") save(); if (e.key === "Escape") onCancel(); }}
              style={{ ...FI(), fontSize: 12, padding: "5px 7px", width: "100%", boxSizing: "border-box" }} />
            {f.note && <div style={{ fontSize: 10, color: C.inkFaint, marginTop: 2, lineHeight: 1.4 }}>{f.note}</div>}
          </>}
        </div>
      ))}
      <div style={{ display: "flex", gap: 6 }}>
        <button type="button" disabled={busy} onClick={save}
          style={{ background: C.teal, color: "#fff", border: "none", borderRadius: 6, padding: "5px 14px", fontSize: 11.5, fontWeight: 700, cursor: busy ? "default" : "pointer", opacity: busy ? .6 : 1 }}>{busy ? "Saving…" : "Save"}</button>
        <button type="button" onClick={onCancel}
          style={{ border: `1px solid ${C.border}`, background: "transparent", color: C.inkFaint, borderRadius: 6, padding: "5px 9px", fontSize: 11, cursor: "pointer" }}>Cancel</button>
      </div>
      {(bad || err) && <div style={{ fontSize: 11, color: C.red, lineHeight: 1.45 }}>{bad || err}</div>}
    </div>
  );
}

// The mailer's look, as it starts; a saved draft keeps its own.
const DESIGN_DEFAULTS = () => ({
    layout: "editorial",
    columns: 2, accent: "#9a6200", ink: "#1a1308", pageBg: "#e5e6e6", cardBg: "#ffffff",
    font: "serif", showPrice: true, showMeta: true, showCta: true, showDivider: false,
    cornerStyle: "square", ctaStyle: "outline", ctaLabel: "Shop now",
    headingSize: 26, footer: "",
    headerImage: EARTH_LOGO_URL,
    logoWidth: 150,
    // Editorial furniture — the standing trade CTA is pre-filled because it is
    // the same invitation on every mailer; blank the line to drop the panel.
    bannerImage: "", priceSuffix: "", dateLine: "",
    // The in-stock banner is drawn from these rather than uploaded as a graphic,
    // so it stays sharp, readable on a phone, and survives blocked images.
    promoRibbon: "Limited lots · Special pricing", promoTitle: "IN-STOCK SPECIALS",
    promoSubtitle: "Special prices · Shipping included",
    promoNote: "Current inventory available for immediate dispatch.",
    promoBadges: "📦 In stock | Available now\n🚚 Ready to ship | Quick dispatch\n🌐 Shipping included | No extra charges",
    promoColor: "#14331f",
    productColumns: 2,
    shipIcon: "✈️", shipTitle: "Duty free worldwide shipping",
    shipNote: "All orders ship DDP — the price you see is the price you pay. No customs fees, no import duties, no surprise charges on delivery. Your order clears at our end, not yours.",
    tradeEyebrow: "Trade access", tradeLine: "View full catalogue & wholesale pricing",
    tradeButton: "Log in to the trade site", tradeUrl: "https://trade.eartheditions.co/signin",
    instagramUrl: "https://www.instagram.com/eartheditions_/?hl=fr", addressLine: "",
});

export default function CampaignComposer({ listings = [], onClose, showToast, draft = null, onSaved }) {
  const ds = draft?.state || {};
  const [draftId] = useState(() => draft?.id || uid());
  const [sel, setSel] = useState(() => new Set(ds.sel || []));
  /* The in-stock banner splits the mailer: pieces marked as a deal print under
     it, everything else above. Mark none and the banner stays where it was,
     above the whole run of products. */
  const [deals, setDeals] = useState(() => new Set(ds.deals || []));
  /* Per-card copy for this mailer only. A listing is written for its storefront;
     the card that sells it in an email sometimes wants a shorter name, a lot
     price, or the second photo. Overrides are keyed by listing id and hold only
     the fields actually typed — a blank one falls back to the listing, so the
     card follows later catalogue edits until the moment it is overridden.
     Nothing here is written back to the listing. */
  const [overrides, setOverrides] = useState(() => ds.overrides || {});
  const [editing, setEditing] = useState("");
  const [q, setQ] = useState("");
  /* The picker shows the listings, everything live on the trade site (most
     of it made there, with no listing), or the stock cards in stock — the
     lots and repeatable lines to offer as deals. A trade product that came
     from a listing is that listing, so picking it in either view is the same
     pick, and a send marks it as mailed; the rest have nowhere to keep that. */
  const [source, setSource] = useState(ds.source || "listings");
  /* The picker can take the whole draft while choosing; the email form comes
     back with Done. */
  const [wide, setWide] = useState(false);
  const [trade, setTrade] = useState(null); // live trade products, once asked for
  const [stockCards, setStockCards] = useState(null); // likewise the stock cards
  const [storeMap, setStoreMap] = useState(null); // eartheditions.co's products, by listing id
  const [loadErr, setLoadErr] = useState("");
  const [pricing, setPricing] = useState(null); // { id, busy, err }: the row whose prices are open
  // Prices saved on listings this session: the listings prop is the one handed in when the composer opened.
  const [patched, setPatched] = useState({});
  const [brand, setBrand] = useState(ds.brand ?? "Nikhil Gems");
  const [heading, setHeading] = useState(ds.heading ?? "New arrivals");
  // Every mailer is the same weekly list with a new date on it, so the subject
  // writes itself. Still a plain field — a one-off can say something else.
  const [subject, setSubject] = useState(() => ds.subject ?? `NIKHIL GEMS - WEEKLY MAILING LIST - ${MAILER_DATE}`);
  const [preheader, setPreheader] = useState(ds.preheader ?? "");
  /* Every mailer has opened with the same line telling the reader why it landed
     in their inbox — the standing broadcast-list note. It is prefilled like the
     other standing furniture (promo, shipping, trade) rather than retyped each
     week; clear the field to drop the paragraph entirely. */
  const [intro, setIntro] = useState(() => ds.intro ??
    "You're receiving this email as part of the Nikhil Gems broadcast list, where we share weekly updates on new stones, carvings, and special lots available for order."
  );
  const [senderName, setSenderName] = useState(ds.senderName ?? "Nikhil Gems");
  const [senderEmail, setSenderEmail] = useState(ds.senderEmail ?? "");
  // The list is trade buyers: trade prices and the trade site's pages unless another storefront is chosen.
  const [priceMode, setPriceMode] = useState(ds.priceMode || "trade");
  /* Design lives in one object so preview and the created draft can never drift
     apart — both are rendered from payloadBase() by the same server function. */
  // Drafts saved before 21 Nov 2026 still carry the old Shopify-era button to the retail store's login.
  const [design, setDesign] = useState(() => {
    const d = { ...DESIGN_DEFAULTS(), ...(ds.design || {}) };
    if (/^https?:\/\/(www\.)?eartheditions\.co\/account\/login/.test(d.tradeUrl || "")) { d.tradeUrl = "https://trade.eartheditions.co/signin"; if (/eartheditions\.co/.test(d.tradeButton || "")) d.tradeButton = "Log in to the trade site"; }
    return d;
  });
  const [designOpen, setDesignOpen] = useState(false);
  const [segments, setSegments] = useState([]);
  const [segIds, setSegIds] = useState(() => new Set(ds.segIds || []));
  const [configured, setConfigured] = useState(null); // null=checking
  const [previewHtml, setPreviewHtml] = useState("");
  const [campaignId, setCampaignId] = useState(draft?.omnisendId || "");
  // The Omnisend draft made last, kept after an edit so the final step replaces it rather than adding another.
  const [pushedId, setPushedId] = useState(draft?.omnisendId || "");
  /* Language versions (lib/campaignLang.js): which are on, the translations
     (English line → translated line, kept in the draft), and the Omnisend
     campaign made for each language. */
  const [langOn, setLangOn] = useState(() => ds.langOn || { ja: true });
  const [tr, setTr] = useState(() => ds.tr || {});
  const [langCampaigns, setLangCampaigns] = useState(() => draft?.omnisendLang || {});
  const [gmailFields, setGmailFields] = useState({});
  const [testTo, setTestTo] = useState("");
  const [testedOk, setTestedOk] = useState(false);
  const [busy, setBusy] = useState("");
  // Stamps written this session, so a row updates the moment the send lands
  // rather than waiting for the listings prop to come back around.
  const [stamps, setStamps] = useState({});
  const [err, setErr] = useState("");
  // Lots: offers by video that aren't stock (src/CampaignLots.jsx). Picked ones print after the pieces.
  const [lots, setLots] = useState([]);
  /* Pieces already mailed: the sent ledger, back-filled from Omnisend and the
     Gmail log as the composer opens (reads only, never sends). */
  const [ledger, setLedger] = useState([]);
  const [hideSent, setHideSent] = useState(() => localStorage.getItem("cc-hide-sent") === "1");
  const [unsentFirst, setUnsentFirst] = useState(() => localStorage.getItem("cc-unsent-first") !== "0");
  useEffect(() => { localStorage.setItem("cc-hide-sent", hideSent ? "1" : "0"); localStorage.setItem("cc-unsent-first", unsentFirst ? "1" : "0"); }, [hideSent, unsentFirst]);
  useEffect(() => {
    let live = true;
    loadSent().then(v => live && setLedger(v));
    const omni = async payload => {
      const r = await fetch("/api/omnisend", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      return d;
    };
    backfillSent({ omni }).then(({ added }) => { if (live && added.length) setLedger(l => [...added, ...l]); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const [lotSel, setLotSel] = useState(() => new Set(ds.lotSel || []));
  useEffect(() => { loadLots().then(setLots); }, []);
  /* A piece or stock card with a video can go out as its photo, its video
     (frame with ▶, opening on YouTube) or both. The video goes to YouTube
     unlisted the first time it's chosen. */
  const [vids, setVids] = useState({});
  const [vidBusy, setVidBusy] = useState({});
  useEffect(() => { loadKFresh(CAMPAIGN_VIDEOS_KEY).then(v => setVids(v && typeof v === "object" ? v : {})).catch(() => {}); }, []);
  const ensureVideo = async l => {
    const src = l.video;
    if (!src || vids[src]?.url) return;
    setVidBusy(b => ({ ...b, [l.id]: "Sending the video to YouTube…" }));
    try {
      const d = await videoToYoutube(src, { title: l.title, text: l.description || "", onStep: t => setVidBusy(b => ({ ...b, [l.id]: t })) });
      let poster = "";
      try { poster = await posterFromVideo(src, String(l.id).replace(/[^a-z0-9-]/gi, "-")); } catch {}
      if (!poster) try { poster = await makePoster(youtubeId(d.url), String(l.id).replace(/[^a-z0-9-]/gi, "-")); } catch {}
      const fresh = (await loadKFresh(CAMPAIGN_VIDEOS_KEY).catch(() => null)) || {};
      const next = { ...fresh, [src]: { url: d.url, poster, at: new Date().toISOString() } };
      await saveKV(CAMPAIGN_VIDEOS_KEY, next);
      setVids(next);
      showToast?.(`✓ Video on YouTube (unlisted)${d.note ? ` — ${d.note}` : ""}`, d.note ? 9000 : 4000);
    } catch (e) { setErr(`Video: ${e.message}`); setOverrides(o => ({ ...o, [l.id]: { ...(o[l.id] || {}), media: "photo" } })); }
    setVidBusy(b => { const n = { ...b }; delete n[l.id]; return n; });
  };
  const toggleLot = id => setLotSel(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });

  const post = async payload => {
    const r = await fetch("/api/omnisend", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.error) throw new Error(d.error || `Request failed (${r.status})`);
    return d;
  };

  useEffect(() => {
    (async () => {
      try {
        const s = await post({ action: "status" });
        setConfigured(!!s.configured && s.valid !== false);
        if (s.configured && s.valid === false) setErr(s.error || "Omnisend rejected the API key.");
        if (s.configured && s.valid !== false) {
          try { const g = await post({ action: "segments" }); setSegments(g.segments || []); } catch {}
        }
      } catch (e) { setConfigured(false); setErr(e.message); }
    })();
  }, []);

  /* Where each piece's price lives, read once the composer opens: the store
     products on eartheditions.co, the trade site's products and the stock
     cards. The email prints those prices, and a price set here is saved to
     them, so the email, the ERP and both sites agree. */
  useEffect(() => {
    const fail = what => e => setLoadErr(`Couldn't load ${what}: ${e.message}`);
    loadStoreFacts().then(setStoreMap).catch(fail("eartheditions.co's prices"));
    loadLiveTrade().then(setTrade).catch(fail("the trade site"));
    loadK(KEYS.stock).then(rows => setStockCards(Array.isArray(rows) ? rows : [])).catch(fail("the stock cards"));
  }, []);
  const UNIT = { pcs: "pc", gm: "g" };
  const cardFacts = c => ({ id: c.id, sku: c.sku || "", price: +c.listPrice || 0, unit: c.pricingMode ? "lot" : UNIT[c.unit] || c.unit || "pc", lot: !!c.pricingMode, region: c.region || "",
    qty: [c.qty && `${c.qty} ${c.unit || ""}`, c.qty2 && `${c.qty2} ${c.unit2 || ""}`].filter(Boolean).join(" · ") });
  const { pool, tradeView, stockView, cardById } = useMemo(() => {
    const base = listings.map(l => patched[l.id] ? { ...l, ...patched[l.id] } : l);
    const byId = new Map(base.map(l => [String(l.id), l]));
    const byProduct = new Map(base.filter(l => l.platforms?.trade?.product_id).map(l => [String(l.platforms.trade.product_id), l]));
    const tied = new Map(), only = [], view = [];
    for (const r of trade || []) {
      const t = { id: r.id, title: r.title || "", url: `${TRADE_SITE}/p/${r.id}`, price: +r.price || 0, unit: ["piece", "lot", "ct"].includes(r.unit) ? r.unit : "kg", options: (r.variants || []).length };
      const lid = r.source?.listing_id || (String(r.id).startsWith("lm-") ? String(r.id).slice(3) : "");
      const l = byId.get(String(lid)) || byProduct.get(String(r.id));
      if (l) { if (!tied.has(l.id)) { const item = { ...l, _trade: t }; tied.set(l.id, item); view.push(item); } continue; }
      const item = { id: `trade:${r.id}`, noListing: true, title: r.title, material: r.material, shape: r.shape, description: r.description || "",
        images: (r.images || []).filter(u => typeof u === "string"), _trade: t };
      only.push(item); view.push(item);
    }
    // In stock: something left on the card and not sold. A lot priced by the kilo or piece keeps its rate in Stock.
    const cardById = new Map((stockCards || []).map(c => [c.id, c]));
    const cards = (stockCards || []).filter(c => (+c.qty > 0 || +c.qty2 > 0) && !c.soldDate).map(c => ({
      id: `stock:${c.id}`, noListing: true, title: [c.material, c.shape].filter(Boolean).join(" ") || c.sku || "Stock card",
      material: c.material, shape: c.shape, size: c.size, sku: c.sku,
      images: [...new Set([...(Array.isArray(c.photos) ? c.photos : []), c.photo].filter(u => typeof u === "string" && /^https?:/.test(u)))],
      video: typeof c.video === "string" && /^https?:/.test(c.video) ? c.video : "",
      _stock: cardFacts(c),
    }));
    return { pool: [...base.map(l => tied.get(l.id) || l), ...only, ...cards], tradeView: view, stockView: cards, cardById };
  }, [listings, patched, trade, stockCards]);
  const storeOf = l => (!l.noListing && storeMap?.[l.id]) || null;
  const cardOf = l => (!l.noListing && l.linked_stock_id && cardById.get(l.linked_stock_id)) || null;
  // What eartheditions.co charges: the store product's live price, else the listing's own store price, else the old Shopify one.
  const storePrice = l => +storeOf(l)?.price || +l.price_store || +l.price_shopify_earth || 0;
  const storeLink = l => { const s = storeOf(l); return s?.status === "active" && s.handle ? `${STORE_SITE}/products/${s.handle}` : ""; };

  /* Setting a price saves it where it lives. A trade product or stock card
     has one home. A listing has up to three: its store price (pushed to
     eartheditions.co the way Listing Manager does), its trade price (on the
     product, and on the listing, which a sync would otherwise put back) and
     its stock card's, through the same versioned write Stock uses. */
  const saveCard = async (id, v) => {
    const card = ((await loadKFresh(KEYS.stock)) || []).find(c => c.id === id);
    if (!card) throw new Error("That stock card is gone");
    if (card.pricingMode) throw new Error("That card is priced as a lot: set it in Stock");
    const listPrice = v ? String(v) : "";
    await upsertVersionedItemK(KEYS.stock, { ...card, listPrice, updatedAt: new Date().toISOString() }, { prepend: false });
    setStockCards(cs => (cs || []).map(c => c.id === id ? { ...card, listPrice } : c));
  };
  const saveTrade = async (id, v) => {
    await setTradePrice(id, v);
    setTrade(rs => (rs || []).map(r => r.id === id ? { ...r, price: v, variants: (r.variants || []).map(x => ({ ...x, price: v })) } : r));
  };
  const savePrices = async (l, ch) => {
    setPricing(p => ({ ...p, busy: true, err: "" }));
    const done = [];
    try {
      if (l._stock) { await saveCard(l._stock.id, ch.card); done.push("the stock card"); }
      else if (l.noListing) { await saveTrade(l._trade.id, ch.trade); done.push("the trade site"); }
      else {
        const str = v => (v ? String(v) : "");
        const patch = { ...("store" in ch ? { price_store: str(ch.store) } : {}), ...("trade" in ch ? { price_trade: str(ch.trade) } : {}) };
        let row = null;
        if (Object.keys(patch).length) {
          row = ((await loadKFresh(LIST_KEY)) || []).find(x => x.id === l.id);
          if (!row) throw new Error("That listing is gone");
          row = { ...row, ...patch, updated_at: new Date().toISOString() };
          await upsertItemK(LIST_KEY, row, { prepend: false });
          setPatched(m => ({ ...m, [l.id]: { ...(m[l.id] || {}), ...patch } }));
        }
        if ("store" in ch) {
          if (storeOf(l)) {
            await publishListingToStore(row, { syncOnly: true, override: ["price"] });
            const sp = await loadStoreProduct(l.id).catch(() => null);
            setStoreMap(m => ({ ...m, [l.id]: { ...(m?.[l.id] || {}), ...(sp || { price: ch.store }) } }));
            done.push("eartheditions.co");
          } else done.push("the listing (it isn't on eartheditions.co yet)");
        }
        if ("trade" in ch) { if (l._trade) { await saveTrade(l._trade.id, ch.trade); done.push("the trade site"); } else done.push("the listing's trade price"); }
        if ("card" in ch && cardOf(l)) { await saveCard(cardOf(l).id, ch.card); done.push("its stock card"); }
      }
      setPricing(null); invalidate();
      showToast?.(`✓ Price saved: ${done.join(", ")}`);
    } catch (e) { setPricing(p => ({ ...p, busy: false, err: done.length ? `Saved to ${done.join(", ")} — then: ${e.message}` : e.message })); }
  };

  /* The prices a row's editor shows: a trade product's or stock card's own,
     or a listing's three — trade first, as the list is mostly trade buyers. */
  const blockedOptions = t => t?.options > 1 && <>It has {t.options} options with their own prices: <a href={t.url} target="_blank" rel="noreferrer" style={{ color: C.teal, fontWeight: 700 }}>price them on the trade site</a>.</>;
  const lotNote = "Priced as a lot, by the kilo or piece: set it on the card in Stock, where the rate is kept with it.";
  const priceFields = l => {
    if (l._stock) return [{ k: "card", label: `📦 Stock card${l._stock.sku ? ` ${l._stock.sku}` : ""}`, unit: l._stock.unit, value: l._stock.price, note: "Saved on the stock card.", blocked: l._stock.lot && lotNote }];
    if (l.noListing) return [{ k: "trade", label: "🤝 Trade site", unit: l._trade.unit, value: l._trade.price, note: "0 = price on request. Buyers see it straight away.", blocked: blockedOptions(l._trade) }];
    const st = storeOf(l), c = cardOf(l), cf = c && cardFacts(c);
    return [
      { k: "trade", label: "🤝 Trade site", unit: l._trade?.unit, value: l._trade ? l._trade.price : +l.price_trade || 0, blocked: blockedOptions(l._trade),
        note: l._trade ? "On the trade site: buyers see it straight away." : "Not on the trade site: kept on the listing for when it goes up." },
      { k: "store", label: "🛒 eartheditions.co", value: storePrice(l),
        note: st ? (st.status === "active" ? "Live on eartheditions.co." : `On eartheditions.co (${st.status}).`) + (+l.price_store > 0 ? "" : " Follows the Etsy price until you set one.") : "Not on eartheditions.co: kept on the listing." },
      cf ? { k: "card", label: `📦 Stock card${cf.sku ? ` ${cf.sku}` : ""}`, unit: cf.unit, value: cf.price, note: [cf.qty, cf.region].filter(Boolean).join(" · ") || "Its stock card.", blocked: cf.lot && lotNote }
        : { info: "No stock card linked: link one on the listing in Listing Manager to price it here too." },
    ];
  };

  // Money shown per product depends on which storefront the mailer is for —
  // Earth Editions is wholesale/login-to-view, so "no prices" is a first-class option.
  const priceOf = (l, mode = priceMode) => {
    const none = { price: "", priceValue: null, currency: "" };
    if (mode === "none") return none;
    // A trade product or stock card with no listing has one price, its own, whichever storefront is chosen.
    const own = l._stock || (l.noListing ? l._trade : null)
      || (mode === "trade" ? l._trade || (+l.price_trade > 0 ? { price: +l.price_trade, unit: "" } : null) : null);
    if (own || mode === "trade") {
      const v = own?.price || 0;
      return v ? { price: `$${v.toLocaleString("en-US")}${own.unit ? ` / ${own.unit}` : ""}`, priceValue: v, currency: "USD" } : none;
    }
    if (mode === "earth") { const v = storePrice(l); return v ? { price: `$${v.toLocaleString("en-US")}`, priceValue: v, currency: "USD" } : none; }
    const map = { aty: ["price_shopify_aty", "INR", "₹"], etsy: ["price_etsy", "INR", "₹"] };
    const [field, currency, sym] = map[mode] || [];
    const v = +l[field] || 0;
    if (!v) return none;
    return { price: `${sym}${v.toLocaleString(currency === "INR" ? "en-IN" : "en-US")}`, priceValue: v, currency };
  };
  // A card goes where its price comes from: the trade site's page with trade prices, eartheditions.co with its prices.
  const shopLink = l => (priceMode === "earth" && storeLink(l)) || l.platforms?.shopify_earth?.storefront_url || l.platforms?.shopify_aty?.storefront_url || l.platforms?.etsy?.url || l.platforms?.ebay?.url || storeLink(l) || "";
  const linkOf = l => priceMode === "trade" ? l._trade?.url || shopLink(l) : shopLink(l) || l._trade?.url || "";
  /* The name a card prints: the trade site's own short name for the lot, not
     the long Etsy-style title (Sir, 11 Dec: "show the trade card name not this
     fancy name for all"). Its "(1 kg)" is dropped: the price already says per
     what. A piece not on the trade site gets the same plain name, cut from its title. */
  const plainName = t => String(t || "").replace(TRADE_QTY_RE, "")
    .replace(/^\s*[\d.,\s–-]+(?:x\s*[\d.]+\s*)?(?:mm|cm|inch(?:es)?|in|g|gm|gms|kg|ct|carats?)\b\.?\s*[|:–—-]?\s*/i, "")
    .split(/\s+[-–—|]\s+|\s*[|:]\s*|,\s|(?<=[a-z])-\s/i).map(x => x.trim()).find(Boolean) || "";
  const nameOf = l => plainName(l._trade?.title) || plainName(simpleName(l.title)) || plainName(l.title) || l.title || "Untitled";
  const metaOf = l => [l.material, l.shape, l.size].filter(Boolean).join(" · ");
  const baseProduct = l => ({
    id: l.id, title: nameOf(l), deal: deals.has(l.id),
    image: (l.images || [])[0] || "",
    url: linkOf(l),
    meta: metaOf(l),
    description: l.description || "",
    ...priceOf(l),
  });
  const toProduct = l => {
    const o = overrides[l.id] || {};
    const p = baseProduct(l);
    for (const k of ["title", "meta", "price", "image", "url"]) {
      if (typeof o[k] === "string" && o[k].trim()) p[k] = o[k].trim();
    }
    // A card with no price reads as "ask us" — which is the point for a piece
    // whose number is negotiated, sitting beside pieces that print theirs.
    if (o.hidePrice) { p.price = ""; p.priceValue = null; }
    if (o.hideMeta) p.meta = "";
    return p;
  };
  // Photo, video or both: the video card is the frame with ▶, linking to YouTube.
  const mediaOf = l => (l.video && overrides[l.id]?.media) || "photo";
  const toProducts = l => {
    const p = toProduct(l), m = mediaOf(l), v = vids[l.video];
    if (m === "photo" || !v?.url) return [p];
    const vc = { ...p, image: v.poster || p.image, url: v.url, video: true };
    return m === "video" ? [vc] : [p, { ...vc, id: `${p.id}:video`, noSync: true }];
  };
  const edited = l => ["hidePrice", "hideMeta"].some(k => (overrides[l.id] || {})[k])
    || [...OVERRIDABLE.map(f => f.key), "image"].some(k => (overrides[l.id] || {})[k]?.trim());
  const setOverride = (id, key, val) => {
    setOverrides(o => ({ ...o, [id]: { ...(o[id] || {}), [key]: val } }));
    invalidate();
  };
  const clearOverrides = id => { setOverrides(o => { const n = { ...o }; delete n[id]; return n; }); invalidate(); };

  /* What a row already knows about being mailed: every campaign it went out
     in, from any of its ids or links, oldest first. */
  const sentIndex = useMemo(() => buildSentIndex(ledger, listings), [ledger, listings]);
  const rowKeys = l => {
    const k = [];
    if (l._stock) k.push(`s:${l._stock.id}`);
    else if (!l.noListing) k.push(`l:${l.id}`);
    if (l._trade) k.push(`t:${l._trade.id}`);
    const c = cardOf(l); if (c) k.push(`s:${c.id}`);
    const st = storeOf(l);
    for (const u of [l._trade?.url, storeLink(l), st?.handle && `${STORE_SITE}/products/${st.handle}`, l.platforms?.etsy?.url, l.platforms?.shopify_earth?.storefront_url, l.platforms?.shopify_aty?.storefront_url]) {
      const n = normUrl(u); if (n) k.push(`u:${n}`);
    }
    return k;
  };
  const sendsCache = new Map(); // per render: the picker asks for each row more than once
  const sendsOf = l => { let v = sendsCache.get(l.id); if (!v) { v = sentFor(sentIndex, rowKeys(l)); sendsCache.set(l.id, v); } return v; };
  const sentLabel = iso => {
    const d = new Date(iso);
    if (isNaN(d)) return "";
    return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(d.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) });
  };
  const viaLabel = s => s.via === "gmail" ? "Gmail" : s.via === "omnisend" ? "Omnisend" : "";

  const ql = q.toLowerCase();
  const matched = source === "lots" ? [] : (source === "trade" ? tradeView : source === "stock" ? stockView : pool.slice(0, listings.length)).filter(l => !ql || `${l.title || ""} ${l.material || ""} ${l.sku || ""}`.toLowerCase().includes(ql));
  const sentCountHere = matched.filter(l => sendsOf(l).length).length;
  // Picked rows always stay in view, so hiding sent pieces never hides a choice.
  const shownRows = hideSent ? matched.filter(l => sel.has(l.id) || !sendsOf(l).length) : matched;
  const visible = unsentFirst && !hideSent ? [...shownRows.filter(l => !sendsOf(l).length), ...shownRows.filter(l => sendsOf(l).length)] : shownRows;
  const chosen = pool.filter(l => sel.has(l.id));
  const pickedLots = lots.filter(l => lotSel.has(l.id));
  const products = [...chosen.flatMap(toProducts), ...pickedLots.map(lotToProduct)];
  const payloadBase = () => ({ brand, heading, intro, products, ...design });
  // Every line a buyer reads, the Gmail note included, for the language versions.
  const langStrings = stringsOf({ ...payloadBase(), subject, preheader, ...gmailFields });
  const langsReady = Object.keys(LANGS).filter(l => langOn[l]);
  const langMissing = langsReady.filter(l => missingOf(langStrings, tr[l]).length);
  const langPayload = (l, extra = {}) => translatedPayload({ ...payloadBase(), subject, preheader, ...extra }, tr[l] || {}, l);

  const toggle = id => setSel(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const toggleDeal = id => { setDeals(d => { const n = new Set(d); n.has(id) ? n.delete(id) : n.add(id); return n; }); invalidate(); };
  // Any edit invalidates the draft that's already in Omnisend.
  const invalidate = () => { setCampaignId(""); setTestedOk(false); };
  /* After an edit the language campaigns in Omnisend are out of date too; they
     stay recorded so the next Final deletes them (like pushedId). */
  // Any design change invalidates the draft already sitting in Omnisend.
  const setD = (k, v) => { setDesign(d => ({ ...d, [k]: v })); invalidate(); };

  /* Saved in the ERP as you work, a moment after each change. */
  const [savedAt, setSavedAt] = useState(draft?.updatedAt || "");
  const [saveErr, setSaveErr] = useState("");
  const draftRow = (extra = {}) => ({
    id: draftId, name: CAMPAIGN_NAME, subject, count: sel.size + lotSel.size, status: "draft",
    createdAt: draft?.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString(),
    omnisendId: pushedId || "",
    omnisendLang: langCampaigns,
    state: { sel: [...sel], deals: [...deals], overrides, source, brand, heading, subject, preheader, intro, senderName, senderEmail, priceMode, design, segIds: [...segIds], lotSel: [...lotSel], langOn, tr },
    ...extra,
  });
  const sent = useState({ v: draft?.status === "sent" })[0];
  const saveDraft = async (extra = {}) => {
    if (sent.v && extra.status !== "sent") return null; // a sent campaign stays as it went
    if (!draft && !sel.size && !lotSel.size && !savedAt) return null; // opened and closed with nothing picked: no draft
    if (extra.status === "sent") sent.v = true;
    const row = draftRow(extra);
    try { await upsertItemK(CAMPAIGN_DRAFTS_KEY, row, { prepend: true }); setSavedAt(row.updatedAt); setSaveErr(""); onSaved?.(row); }
    catch (e) { setSaveErr(e.message || "not saved"); }
    return row;
  };
  const firstRun = useState({ v: true })[0];
  useEffect(() => {
    if (firstRun.v) { firstRun.v = false; return; } // opening isn't a change
    const t = setTimeout(() => saveDraft(), 1500);
    return () => clearTimeout(t);
  }, [sel, deals, overrides, brand, heading, subject, preheader, intro, senderName, senderEmail, priceMode, design, segIds, lotSel, pushedId, langOn, tr, langCampaigns]);

  const saveAndClose = async () => { await saveDraft(); onClose(); };

  const previewLang = async l => {
    setBusy("preview"); setErr("");
    try { const d = await post({ action: "preview", ...langPayload(l) }); setPreviewHtml(d.html || ""); }
    catch (e) { setErr(e.message); } finally { setBusy(""); }
  };
  const doPreview = async () => {
    setBusy("preview"); setErr("");
    try { const d = await post({ action: "preview", ...payloadBase() }); setPreviewHtml(d.html || ""); }
    catch (e) { setErr(e.message); } finally { setBusy(""); }
  };
  // The final step: the campaign goes to Omnisend as a draft there, replacing the one sent before.
  const doCreate = async () => {
    setBusy("create"); setErr("");
    try {
      if (langMissing.length) throw new Error(`Translate the ${langMissing.map(l => LANGS[l].label).join(", ")} version first (Languages, below) — or untick it`);
      if (pushedId && pushedId !== campaignId) await post({ action: "delete_campaign", campaignId: pushedId }).catch(() => {});
      for (const id of Object.values(langCampaigns)) if (id) await post({ action: "delete_campaign", campaignId: id }).catch(() => {});
      await post({ action: "sync_products", products: products.filter(p => !p.isLot && !p.noSync) }).catch(() => {}); // catalog sync is best-effort
      /* Each language's subscribers are tagged in Omnisend and put in a
         segment; the English campaign leaves that segment out. */
      const segOf = {};
      for (const l of langsReady) {
        for (let i = 0; i < 60; i++) {
          const r = await post({ action: "lang_prepare", lang: l });
          if (r.segmentId) { segOf[l] = r.segmentId; break; }
          showToast?.(`Marking ${LANGS[l].label} subscribers in Omnisend… ${r.total - r.todo} of ${r.total}`);
        }
        if (!segOf[l]) throw new Error(`Couldn't get the ${LANGS[l].label} subscribers ready in Omnisend`);
      }
      const d = await post({
        action: "create_campaign", ...payloadBase(),
        // Omnisend's campaign name is internal-only; the date alone is how the
        // list has always been labelled there.
        name: CAMPAIGN_NAME, subject, preheader, senderName, senderEmail: senderEmail || undefined,
        segmentIds: [...segIds], excludeSegmentIds: Object.values(segOf),
      });
      const made = {};
      for (const l of langsReady) {
        const lp = langPayload(l);
        const x = await post({ action: "create_campaign", ...lp, name: `${CAMPAIGN_NAME} (${LANGS[l].label})`, senderName, senderEmail: senderEmail || undefined, segmentIds: [segOf[l]] });
        made[l] = x.campaignId;
      }
      setLangCampaigns(made);
      setCampaignId(d.campaignId); setPushedId(d.campaignId); setTestedOk(false);
      showToast?.(langsReady.length ? `✓ In Omnisend — English + ${langsReady.map(l => LANGS[l].label).join(", ")}. Send yourself a test, then send` : "✓ In Omnisend — send yourself a test, then send to the list");
    } catch (e) { setErr(e.message); } finally { setBusy(""); }
  };
  const doTest = async () => {
    setBusy("test"); setErr("");
    try {
      await post({ action: "test_email", campaignId, emails: [testTo] });
      for (const id of Object.values(langCampaigns)) if (id) await post({ action: "test_email", campaignId: id, emails: [testTo] });
      setTestedOk(true); showToast?.(`✓ Test${Object.keys(langCampaigns).length ? "s (every language)" : ""} sent to ${testTo}`);
    }
    catch (e) { setErr(e.message); } finally { setBusy(""); }
  };
  /* A send is the only thing that marks a listing as mailed — a draft or a test
     is not, since neither reaches the list. Best-effort: the campaign is already
     out the door, so a failed stamp is reported, never thrown. */
  const recordSend = async (sendId = campaignId, via = "omni") => {
    const campaignId = sendId;
    const sentAt = new Date().toISOString();
    const fresh = await loadK(LIST_KEY).catch(() => null);
    const byId = new Map((Array.isArray(fresh) ? fresh : listings).map(l => [l.id, l]));
    const done = {};
    // A trade product or stock card with no listing behind it has nowhere to keep the stamp.
    for (const l of chosen.filter(l => !l.noListing)) {
      const row = byId.get(l.id) || l;
      const prior = (Array.isArray(row.campaigns) ? row.campaigns : []).filter(c => c.id !== campaignId);
      await upsertItemK(LIST_KEY, {
        ...row,
        campaigns: [...prior, { id: campaignId, name: CAMPAIGN_NAME, subject, sentAt, deal: deals.has(l.id) }],
        last_campaign_at: sentAt,
      }, { prepend: false });
      done[l.id] = sentAt;
    }
    setStamps(s => ({ ...s, ...done }));
    // Every piece, trade-only and stock cards included, goes in the sent ledger.
    const row = { id: `${via}:${campaignId}`, via: via === "gmail" ? "gmail" : "omnisend", name: CAMPAIGN_NAME, subject, sentAt, draftId,
      items: [...chosen.map(l => ({ id: l.id, title: l.title || "", url: linkOf(l), ...(l._trade ? { tradeId: l._trade.id } : {}), ...(l._stock ? { stockId: l._stock.id } : cardOf(l) ? { stockId: cardOf(l).id } : {}) })),
        ...pickedLots.map(l => ({ id: `lot:${l.id}`, title: l.title || "" }))] };
    try { await recordSent(row); } finally { setLedger(l => [row, ...l.filter(r => r.id !== row.id)]); }
    if (pickedLots.length) {
      const fresh = await loadLots();
      const next = fresh.map(l => lotSel.has(l.id) ? { ...l, mailedAt: sentAt, campaigns: [...(l.campaigns || []), { id: campaignId, name: CAMPAIGN_NAME, subject, sentAt }] } : l);
      await saveLots(next); setLots(next);
    }
  };

  const doSend = async () => {
    const audience = (segIds.size ? `${segIds.size} segment(s)` : "ALL subscribers") + (Object.keys(langCampaigns).length ? ` (${Object.keys(langCampaigns).map(l => LANGS[l]?.label).join(", ")} subscribers get their own language)` : "");
    if (!window.confirm(`Send "${subject}" to ${audience}?\n\nThis emails real people and cannot be undone.`)) return;
    if (window.prompt('Type SEND to confirm:') !== "SEND") { showToast?.("Cancelled — nothing sent"); return; }
    setBusy("send"); setErr("");
    try {
      await post({ action: "send", campaignId, confirm: "SEND" });
      for (const [l, id] of Object.entries(langCampaigns)) if (id) {
        try { await post({ action: "send", campaignId: id, confirm: "SEND" }); }
        catch (e) { showToast?.(`⚠ English sent, but the ${LANGS[l]?.label || l} one failed: ${e.message} — send it from Omnisend`, 12000); }
      }
      showToast?.("📣 Campaign sent");
      await saveDraft({ status: "sent", sentAt: new Date().toISOString(), omnisendId: campaignId }).catch(() => {});
      try { await recordSend(); showToast?.(`✓ ${chosen.length + pickedLots.length} piece(s) marked as sent`); }
      catch (e) { showToast?.(`Sent — but the listings weren't marked: ${e.message}`); }
      onClose();
    }
    catch (e) { setErr(e.message); } finally { setBusy(""); }
  };

  const m = mob();
  const card = { background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: m ? 11 : 14, minWidth: 0 };
  const lab = { fontSize: 9.5, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .6, marginBottom: 4, display: "block" };

  return (
    <div className="cc-root" onClick={e => e.target === e.currentTarget && saveAndClose()} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.5)", zIndex: 1000, display: "flex", alignItems: mob() ? "stretch" : "center", justifyContent: "center", padding: mob() ? 0 : 20 }}>
      {/* Phones: iOS zooms the page on focusing any field under 16px, which is what
          left the composer stuck wider than the screen. */}
      <style>{`@media (max-width:699px){.cc-root input:not([type=checkbox]):not([type=color]),.cc-root select,.cc-root textarea{font-size:16px!important}}`}</style>
      <div style={{ background: C.bg, borderRadius: m ? 0 : 16, width: "min(1100px,100%)", maxHeight: "100%", height: m ? "100%" : "auto", display: "flex", flexDirection: "column", overflow: "hidden", minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", flexWrap: m ? "wrap" : "nowrap", gap: m ? "4px 10px" : 12, padding: m ? "calc(10px + env(safe-area-inset-top)) 12px 10px" : "14px 18px", borderBottom: `1px solid ${C.border}`, background: C.surface, flexShrink: 0 }}>
          <div style={{ fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: m ? 19 : 20, fontWeight: 700, color: C.ink, lineHeight: 1, whiteSpace: "nowrap", flex: m ? 1 : "none", minWidth: 0 }}>📣 {draft ? "Campaign draft" : "New-products campaign"}</div>
          {m && <button onClick={saveAndClose} style={{ background: "transparent", border: `1px solid ${C.border}`, borderRadius: 8, padding: "7px 12px", fontSize: 12.5, fontWeight: 700, cursor: "pointer", color: C.ink, whiteSpace: "nowrap" }}>Save & close</button>}
          <div style={{ fontSize: 11, color: C.inkFaint, order: m ? 2 : 0, width: m ? "100%" : "auto", display: m ? "flex" : "block", gap: 8, flexWrap: "wrap" }}>{sel.size + lotSel.size} selected{lotSel.size ? ` (${lotSel.size} lot${lotSel.size === 1 ? "" : "s"})` : ""}{products.filter(p => p.deal).length ? ` · ${products.filter(p => p.deal).length} under the banner` : ""}
            {m && <span style={{ color: saveErr ? C.red : C.inkFaint }}>{saveErr ? `⚠ Not saved: ${saveErr}` : savedAt ? `· Saved ${new Date(savedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}` : ""}</span>}
          </div>
          {!m && <div style={{ flex: 1 }} />}
          {!m && <span style={{ fontSize: 11, color: saveErr ? C.red : C.inkFaint }}>{saveErr ? `⚠ Not saved: ${saveErr}` : savedAt ? `Saved in the ERP ${new Date(savedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}` : ""}</span>}
          {!m && <button onClick={saveAndClose} style={{ background: "transparent", border: `1px solid ${C.border}`, borderRadius: 8, padding: "6px 14px", fontSize: 12, fontWeight: 700, cursor: "pointer", color: C.ink }}>Save & close</button>}
        </div>

        {configured === false && (
          <div style={{ margin: 14, padding: "12px 14px", background: "#fff8e6", border: "1px solid #f0dfae", borderRadius: 10, fontSize: 12.5, color: "#8a6d1a", lineHeight: 1.55, flexShrink: 0 }}>
            <strong>Omnisend isn't connected yet.</strong> Create an API key in Omnisend → <em>API Keys</em>, then add it in Vercel → Settings → Environment Variables as <code>OMNISEND_API_KEY</code> and redeploy. {err && <div style={{ marginTop: 6, color: C.red }}>{err}</div>}
          </div>
        )}

        <div style={{ flex: 1, minHeight: 0, display: "grid", gridTemplateColumns: m || wide ? "minmax(0,1fr)" : "320px minmax(0,1fr)", alignContent: "start", gap: m ? 10 : 14, padding: m ? "10px 10px calc(14px + env(safe-area-inset-bottom))" : 14, overflowY: "auto", overflowX: "hidden", WebkitOverflowScrolling: "touch" }}>
          {/* Product picker */}
          <div style={{ ...card, display: "flex", flexDirection: "column", minHeight: m ? "auto" : 0 }}>
            <div style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 8 }}>
            <div style={{ flex: 1, minWidth: 0, display: "flex", gap: 4, background: C.card, borderRadius: 8, padding: 3, overflowX: "auto", scrollbarWidth: "none" }}>
              {[["listings", `Listings (${listings.length})`], ["trade", `Trade site${trade ? ` (${tradeView.length})` : ""}`], ["stock", `Stock cards${stockCards ? ` (${stockView.length})` : ""}`], ["lots", `🎥 Lots${lots.length ? ` (${lots.length})` : ""}`]].map(([k, label]) => (
                <button key={k} type="button" onClick={() => setSource(k)}
                  style={{ flex: m ? "0 0 auto" : 1, whiteSpace: "nowrap", border: "none", borderRadius: 6, padding: m ? "8px 10px" : "6px 8px", fontSize: m ? 12.5 : 11.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit",
                    background: source === k ? C.surface : "transparent", color: source === k ? C.ink : C.inkFaint, boxShadow: source === k ? "0 1px 2px rgba(0,0,0,.08)" : "none" }}>{label}</button>
              ))}
            </div>
            {!m && <button type="button" onClick={() => setWide(w => !w)} title={wide ? "Back to the email" : "Use the whole window to pick"}
              style={{ flexShrink: 0, border: wide ? "none" : `1px solid ${C.border}`, background: wide ? C.ink : C.surface, color: wide ? "#FAF0DC" : C.ink, borderRadius: 7, padding: "6px 10px", fontSize: 11.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" }}>{wide ? "✓ Done" : "⤢ Bigger"}</button>}
            </div>
            {source === "trade" && priceMode !== "trade" && trade && (
              <div style={{ fontSize: 11, color: C.inkMid, background: C.tealBg, borderRadius: 7, padding: "7px 9px", marginBottom: 8, lineHeight: 1.45 }}>
                Everything live on trade.eartheditions.co.{" "}
                <button type="button" onClick={() => { setPriceMode("trade"); invalidate(); }}
                  style={{ border: "none", background: "none", padding: 0, color: C.teal, fontWeight: 700, fontSize: 11, cursor: "pointer", fontFamily: "inherit", textDecoration: "underline" }}>Print trade prices and link to the trade site</button>
              </div>
            )}
            {source === "stock" && stockCards && (
              <div style={{ fontSize: 11, color: C.inkMid, background: C.tealBg, borderRadius: 7, padding: "7px 9px", marginBottom: 8, lineHeight: 1.45 }}>
                Stock cards with something left on them. Their price prints whatever storefront is chosen; a card has no web page, so give it a link under ✎ if you want one.
              </div>
            )}
            {loadErr && <div style={{ fontSize: 11, color: C.red, marginBottom: 8 }}>{loadErr}</div>}
            {source === "lots" && <LotsPanel lots={lots} setLots={setLots} picked={lotSel} togglePick={toggleLot} onChange={invalidate} showToast={showToast} wide={wide && !m} />}
            {source !== "lots" && <input value={q} onChange={e => setQ(e.target.value)} placeholder={source === "trade" ? "Search the trade site…" : source === "stock" ? "Search stock cards — stone, shape, SKU…" : "Search listings…"} style={{ ...FI(), marginBottom: 8 }} />}
            {source !== "lots" && (
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 11, color: C.inkMid, marginBottom: 8 }}>
                <span style={{ fontWeight: 700, color: sentCountHere ? "#a1281c" : C.inkFaint }}>{sentCountHere ? `${sentCountHere} already sent` : "None sent before"}</span>
                <label style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
                  <input type="checkbox" checked={hideSent} onChange={e => setHideSent(e.target.checked)} style={{ accentColor: C.teal }} /> Hide sent
                </label>
                {!hideSent && (
                  <label style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
                    <input type="checkbox" checked={unsentFirst} onChange={e => setUnsentFirst(e.target.checked)} style={{ accentColor: C.teal }} /> Unsent first
                  </label>
                )}
              </div>
            )}
            <div style={{ flex: m ? "0 1 auto" : 1, overflowY: "auto", maxHeight: m ? 300 : 420, display: "flex", flexDirection: "column", gap: 5 }}>
              {((source === "trade" && !trade) || (source === "stock" && !stockCards)) && !loadErr && <div style={{ fontSize: 12, color: C.inkFaint, padding: 10 }}>Loading {source === "trade" ? "the trade site" : "the stock cards"}…</div>}
              {visible.length === 0 && source !== "lots" && (source === "listings" || (source === "trade" ? trade : stockCards)) && <div style={{ fontSize: 12, color: C.inkFaint, padding: 10 }}>Nothing matches.</div>}
              {visible.map(l => {
                const on = sel.has(l.id);
                const o = overrides[l.id] || {};
                const open = editing === l.id;
                const shot = o.image?.trim() || (l.images || [])[0] || "";
                const shown = priceOf(l, priceMode === "none" ? "trade" : priceMode).price;
                const card4 = cardOf(l);
                const detail = l._stock ? [l.sku, l._stock.qty, l._stock.region].filter(Boolean).join(" · ")
                  : [[l.material, l.shape].filter(Boolean).join(" · ") || l.sku || "", card4 && `📦 ${card4.sku || "stock card"}`, !linkOf(l) && "no public link"].filter(Boolean).join(" · ");
                return (
                  <div key={l.id} style={{ borderRadius: 8, background: on ? C.tealBg : "transparent", border: `1px solid ${on ? C.teal : "transparent"}` }}>
                  <label style={{ display: "flex", alignItems: "center", gap: 9, padding: "6px 8px", cursor: "pointer" }}>
                    <input type="checkbox" checked={on} onChange={() => { toggle(l.id); invalidate(); }} style={{ accentColor: C.teal }} />
                    {shot
                      ? <img src={shot} alt="" style={{ width: 34, height: 34, borderRadius: 6, objectFit: "cover", flexShrink: 0 }} />
                      : <div style={{ width: 34, height: 34, borderRadius: 6, background: C.card, flexShrink: 0 }} />}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, color: C.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{o.title?.trim() || nameOf(l)}{edited(l) && <span title="Edited for this mailer" style={{ color: C.teal }}> ✎</span>}</div>
                      {/* The price this card prints, as a button that opens where it's set; then the detail on one line. */}
                      <div style={{ fontSize: 10, color: C.inkFaint, display: "flex", alignItems: "center", gap: 6, marginTop: 2, minWidth: 0 }}>
                        <button type="button" title="Its prices on the trade site, eartheditions.co and its stock card: click to see and set them"
                          onClick={e => { e.preventDefault(); e.stopPropagation(); setPricing(pricing?.id === l.id ? null : { id: l.id }); }}
                          style={{ flexShrink: 0, border: `1px solid ${shown ? C.border : "#d9a441"}`, background: pricing?.id === l.id ? C.surface : shown ? "transparent" : "#fff6e0", color: shown ? C.ink : "#8a6d1a", borderRadius: 5, padding: "1px 6px", fontSize: 10, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap", fontFamily: "inherit" }}>
                          {shown ? `${l._trade?.options > 1 && (priceMode === "trade" || l.noListing) ? "from " : ""}${shown} ✎` : "No price · set"}
                        </button>
                        <span title={detail} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{detail}</span>
                      </div>
                      {(() => {
                        const sends = sendsOf(l);
                        if (!sends.length) return null;
                        const last = sends[sends.length - 1];
                        const tip = `Already sent ${sends.length === 1 ? "once" : `${sends.length} times`}:\n` + sends.slice().reverse().map(c => `${sentLabel(c.sentAt)} — ${c.subject || c.name || "campaign"}${viaLabel(c) ? ` (${viaLabel(c)})` : ""}`).join("\n");
                        return (
                          <div title={tip} style={{ display: "flex", alignItems: "center", gap: 5, marginTop: 3, minWidth: 0 }}>
                            <span style={{ flexShrink: 0, background: "#fdecea", color: "#a1281c", border: "1px solid #f3c2bc", borderRadius: 4, padding: "0 5px", fontSize: 9.5, fontWeight: 800, letterSpacing: .3, textTransform: "uppercase", lineHeight: "15px" }}>
                              ✓ Sent {sentLabel(last.sentAt)}{sends.length > 1 ? ` · ${sends.length}×` : ""}
                            </span>
                            <span style={{ fontSize: 9.5, color: C.inkFaint, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{last.name || last.subject}{viaLabel(last) ? ` · ${viaLabel(last)}` : ""}</span>
                          </div>
                        );
                      })()}
                    </div>
                    {on && l.video && (
                      <span onClick={e => { e.preventDefault(); e.stopPropagation(); }} style={{ display: "flex", flexShrink: 0, border: `1px solid ${C.border}`, borderRadius: 6, overflow: "hidden" }} title={vidBusy[l.id] || "Show the photo, the video (opens on YouTube) or both"}>
                        {[["photo", "📷"], ["video", "🎥"], ["both", "📷+🎥"]].map(([k, t]) => (
                          <button key={k} type="button" disabled={!!vidBusy[l.id]}
                            onClick={() => { setOverride(l.id, "media", k); if (k !== "photo") ensureVideo(l); }}
                            style={{ border: "none", background: mediaOf(l) === k ? C.teal : "transparent", color: mediaOf(l) === k ? "#fff" : C.inkMid, padding: "3px 6px", fontSize: 10, fontWeight: 700, cursor: "pointer", opacity: vidBusy[l.id] ? .5 : 1 }}>{t}</button>
                        ))}
                      </span>
                    )}
                    {on && (
                      <button type="button" title="Print this one under the in-stock banner"
                        onClick={e => { e.preventDefault(); e.stopPropagation(); toggleDeal(l.id); }}
                        style={{ flexShrink: 0, border: `1px solid ${deals.has(l.id) ? C.teal : C.border}`, background: deals.has(l.id) ? C.teal : "transparent", color: deals.has(l.id) ? "#fff" : C.inkFaint, borderRadius: 6, padding: "3px 7px", fontSize: 9.5, fontWeight: 700, letterSpacing: .4, textTransform: "uppercase", cursor: "pointer" }}>
                        Deal
                      </button>
                    )}
                    {on && (
                      <button type="button" title="Edit how this one reads in the mailer"
                        onClick={e => { e.preventDefault(); e.stopPropagation(); setEditing(open ? "" : l.id); }}
                        style={{ flexShrink: 0, border: `1px solid ${open ? C.teal : C.border}`, background: "transparent", color: open ? C.teal : C.inkFaint, borderRadius: 6, padding: "3px 7px", fontSize: 11, cursor: "pointer" }}>
                        ✎
                      </button>
                    )}
                  </label>
                  {pricing?.id === l.id && (
                    <PriceEditor fields={priceFields(l)} busy={!!pricing.busy} err={pricing.err || ""}
                      onSave={ch => savePrices(l, ch)} onCancel={() => setPricing(null)} />
                  )}
                  {on && open && (
                    <div style={{ padding: "2px 8px 10px", display: "grid", gap: 7 }}>
                      {/* The listing's own photos, so picking the second shot is a
                          click rather than a hunt for its URL. */}
                      {(l.images || []).length > 1 && (
                        <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                          {(l.images || []).slice(0, 8).map(src => (
                            <img key={src} src={src} alt="" onClick={() => setOverride(l.id, "image", src === (l.images || [])[0] ? "" : src)}
                              style={{ width: 34, height: 34, borderRadius: 6, objectFit: "cover", cursor: "pointer", border: `2px solid ${src === shot ? C.teal : "transparent"}` }} />
                          ))}
                        </div>
                      )}
                      {OVERRIDABLE.map(f => (
                        <div key={f.key}>
                          <label style={{ ...lab, marginBottom: 2 }}>{f.label}</label>
                          <input value={o[f.key] || ""} onChange={e => setOverride(l.id, f.key, e.target.value)}
                            placeholder={String(baseProduct(l)[f.key] || "—")}
                            disabled={!!(f.hideKey && o[f.hideKey])}
                            style={{ ...FI(), fontSize: 11.5, padding: "5px 7px", ...(f.hideKey && o[f.hideKey] ? { opacity: .45 } : {}) }} />
                          {f.hideKey && (
                            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: C.inkMid, cursor: "pointer", marginTop: 5 }}>
                              <input type="checkbox" checked={!o[f.hideKey]}
                                onChange={e => setOverride(l.id, f.hideKey, !e.target.checked)}
                                style={{ accentColor: C.teal }} />
                              {f.hideLabel}
                            </label>
                          )}
                        </div>
                      ))}
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span style={{ fontSize: 10, color: C.inkFaint, flex: 1 }}>Blank = whatever the listing says. This mailer only.</span>
                        {edited(l) && (
                          <button type="button" onClick={() => clearOverrides(l.id)}
                            style={{ border: `1px solid ${C.border}`, background: "transparent", color: C.inkFaint, borderRadius: 6, padding: "3px 8px", fontSize: 10, fontWeight: 700, cursor: "pointer" }}>
                            Reset
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Compose + preview */}
          <div style={{ display: wide && !m ? "none" : "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
            <div style={{ ...card, display: "grid", gap: 10, gridTemplateColumns: mob() ? "1fr" : "1fr 1fr" }}>
              <div style={{ gridColumn: mob() ? "auto" : "1 / -1" }}>
                <label style={lab}>Subject *</label>
                <input value={subject} onChange={e => { setSubject(e.target.value); invalidate(); }} placeholder="Fresh arrivals — hand-picked this week" style={FI()} />
              </div>
              <div><label style={lab}>Preheader</label><input value={preheader} onChange={e => { setPreheader(e.target.value); invalidate(); }} placeholder="Preview text in the inbox" style={FI()} /></div>
              <div><label style={lab}>Heading</label><input value={heading} onChange={e => { setHeading(e.target.value); invalidate(); }} style={FI()} /></div>
              <div style={{ gridColumn: mob() ? "auto" : "1 / -1" }}>
                <label style={lab}>Intro</label>
                <textarea value={intro} onChange={e => { setIntro(e.target.value); invalidate(); }} rows={3} placeholder="A line or two above the products…" style={{ ...FI(), resize: "vertical" }} />
              </div>
              <div><label style={lab}>Brand</label><input value={brand} onChange={e => { setBrand(e.target.value); invalidate(); }} style={FI()} /></div>
              <div><label style={lab}>Sender name *</label><input value={senderName} onChange={e => { setSenderName(e.target.value); invalidate(); }} style={FI()} /></div>
              <div><label style={lab}>Sender email</label><input value={senderEmail} onChange={e => { setSenderEmail(e.target.value); invalidate(); }} placeholder="verified in Omnisend" style={FI()} /></div>
              <div>
                <label style={lab}>Which price to print</label>
                <select value={priceMode} onChange={e => { setPriceMode(e.target.value); invalidate(); }} style={FI()}>
                  <option value="trade">Trade site ($ per kg, lot or piece; links to the trade site)</option>
                  <option value="earth">eartheditions.co ($; links to the store)</option>
                  <option value="aty">Atyahara (₹)</option>
                  <option value="etsy">Etsy (₹)</option>
                  <option value="none">Print no prices</option>
                </select>
              </div>
              <div style={{ gridColumn: mob() ? "auto" : "1 / -1" }}>
                <button type="button" onClick={() => setDesignOpen(o => !o)}
                  style={{ width: "100%", textAlign: "left", background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: "9px 12px", fontSize: 12, fontWeight: 700, color: C.ink, cursor: "pointer", fontFamily: "inherit", display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ transform: designOpen ? "rotate(90deg)" : "none", transition: "transform .15s", fontSize: 10 }}>▸</span>
                  🎨 Design
                  <span style={{ fontWeight: 500, color: C.inkFaint, fontSize: 11 }}>
                    {design.layout === "editorial" ? "editorial" : design.columns === 1 ? "cards · 1 column" : "cards · 2 columns"} · {design.font === "sans" ? "sans" : "serif"} · {design.cornerStyle}
                  </span>
                  <span style={{ flex: 1 }} />
                  <span style={{ width: 15, height: 15, borderRadius: 4, background: design.accent, border: `1px solid ${C.border}` }} />
                </button>

                {designOpen && (
                  <div style={{ border: `1px solid ${C.border}`, borderTop: "none", borderRadius: "0 0 8px 8px", padding: 12, display: "grid", gap: 12 }}>
                    <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr 1fr" : "repeat(4, 1fr)", gap: 10 }}>
                      <div>
                        <label style={lab}>Layout</label>
                        <select value={design.layout} onChange={e => setD("layout", e.target.value)} style={FI()}>
                          <option value="editorial">Editorial (big photos)</option>
                          <option value="cards">Compact cards</option>
                        </select>
                      </div>
                      <div>
                        <label style={lab}>Columns</label>
                        {design.layout === "cards"
                          ? <select value={design.columns} onChange={e => setD("columns", +e.target.value)} style={FI()}>
                              <option value={2}>Two columns</option>
                              <option value={1}>One column (big)</option>
                            </select>
                          : <select value={design.productColumns} onChange={e => setD("productColumns", +e.target.value)} style={FI()}>
                              <option value={2}>Two columns</option>
                              <option value={1}>One column (big)</option>
                            </select>}
                      </div>
                      <div>
                        <label style={lab}>Font</label>
                        <select value={design.font} onChange={e => setD("font", e.target.value)} style={FI()}>
                          <option value="serif">Serif headings</option>
                          <option value="sans">All sans-serif</option>
                        </select>
                      </div>
                      <div>
                        <label style={lab}>Corners</label>
                        <select value={design.cornerStyle} onChange={e => setD("cornerStyle", e.target.value)} style={FI()}>
                          <option value="rounded">Rounded</option>
                          <option value="square">Square</option>
                        </select>
                      </div>
                      {design.layout === "cards" && (
                        <div>
                          <label style={lab}>Button style</label>
                          <select value={design.ctaStyle} onChange={e => setD("ctaStyle", e.target.value)} style={FI()}>
                            <option value="solid">Solid</option>
                            <option value="outline">Outline</option>
                            <option value="link">Text link</option>
                          </select>
                        </div>
                      )}
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr 1fr" : "repeat(4, 1fr)", gap: 10 }}>
                      {[["accent", "Accent"], ["ink", "Text"], ["pageBg", "Page"], ["cardBg", "Card"]].map(([k, label]) => (
                        <div key={k}>
                          <label style={lab}>{label}</label>
                          <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
                            <input type="color" value={design[k]} onChange={e => setD(k, e.target.value)}
                              style={{ width: 34, height: 32, padding: 0, border: `1px solid ${C.border}`, borderRadius: 6, background: "none", cursor: "pointer", flexShrink: 0 }} />
                            <input value={design[k]} onChange={e => setD(k, e.target.value)} style={{ ...FI(), fontSize: 11, padding: "7px 8px" }} />
                          </div>
                        </div>
                      ))}
                    </div>

                    <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
                      {[["showPrice", "Show price"], ["showMeta", "Show details"], ["showCta", "Show button"], ["showDivider", "Divider between rows"]].map(([k, label]) => (
                        <label key={k} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: C.inkMid, cursor: "pointer" }}>
                          <input type="checkbox" checked={design[k]} onChange={e => setD(k, e.target.checked)} /> {label}
                        </label>
                      ))}
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "1fr 1fr 90px", gap: 10 }}>
                      <div>
                        <label style={lab}>Button label</label>
                        <input value={design.ctaLabel} onChange={e => setD("ctaLabel", e.target.value)} placeholder="View product" style={FI()} />
                      </div>
                      <div>
                        <label style={lab}>Logo URL <span style={{ textTransform: "none", fontWeight: 400 }}>(replaces the brand line)</span></label>
                        <div style={{ display: "flex", gap: 5 }}>
                          <input value={design.headerImage} onChange={e => setD("headerImage", e.target.value)} placeholder="https://…" style={FI()} />
                          <input type="number" min={24} max={540} value={design.logoWidth} onChange={e => setD("logoWidth", +e.target.value)}
                            title="Logo width in px" style={{ ...FI(), width: 68, flexShrink: 0 }} />
                        </div>
                      </div>
                      <div>
                        <label style={lab}>Heading px</label>
                        <input type="number" min={16} max={40} value={design.headingSize} onChange={e => setD("headingSize", +e.target.value)} style={FI()} />
                      </div>
                    </div>

                    {design.layout === "editorial" && (
                      <div style={{ display: "grid", gap: 10, borderTop: `1px solid ${C.border}`, paddingTop: 12 }}>
                        {/* In-stock banner — built in HTML, not an uploaded image. */}
                        <div style={{ display: "grid", gap: 10 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <label style={{ ...lab, marginBottom: 0 }}>In-stock banner</label>
                            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: C.inkMid, cursor: "pointer" }}>
                              <input type="checkbox" checked={!!design.promoTitle || !!design.promoRibbon}
                                onChange={e => {
                                  if (e.target.checked) setDesign(d => ({ ...d, promoTitle: "IN-STOCK SPECIALS", promoRibbon: "Limited lots · Special pricing" }));
                                  else setDesign(d => ({ ...d, promoTitle: "", promoRibbon: "" }));
                                  invalidate();
                                }} /> show
                            </label>
                            <span style={{ fontSize: 11, color: C.inkFaint }}>
                              {products.some(p => p.deal)
                                ? "drawn in the email — no image to host"
                                : "only prints once a listing is marked DEAL"}
                            </span>
                          </div>
                          {(design.promoTitle || design.promoRibbon) && (
                            <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "1fr 1fr", gap: 10 }}>
                              <div>
                                <label style={lab}>Ribbon</label>
                                <input value={design.promoRibbon} onChange={e => setD("promoRibbon", e.target.value)} style={FI()} />
                              </div>
                              <div>
                                <label style={lab}>Banner title</label>
                                <input value={design.promoTitle} onChange={e => setD("promoTitle", e.target.value)} style={FI()} />
                              </div>
                              <div>
                                <label style={lab}>Sub-line</label>
                                <input value={design.promoSubtitle} onChange={e => setD("promoSubtitle", e.target.value)} style={FI()} />
                              </div>
                              <div>
                                <label style={lab}>Note under the rule</label>
                                <input value={design.promoNote} onChange={e => setD("promoNote", e.target.value)} style={FI()} />
                              </div>
                              <div style={{ gridColumn: mob() ? "auto" : "1 / -1" }}>
                                <label style={lab}>Badges <span style={{ textTransform: "none", fontWeight: 400 }}>— one per line, “emoji Label | caption”, up to 3</span></label>
                                <textarea value={design.promoBadges} onChange={e => setD("promoBadges", e.target.value)} rows={3} style={{ ...FI(), resize: "vertical", fontSize: 12 }} />
                              </div>
                              <div>
                                <label style={lab}>Banner colour</label>
                                <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
                                  <input type="color" value={design.promoColor} onChange={e => setD("promoColor", e.target.value)}
                                    style={{ width: 34, height: 32, padding: 0, border: `1px solid ${C.border}`, borderRadius: 6, background: "none", cursor: "pointer", flexShrink: 0 }} />
                                  <input value={design.promoColor} onChange={e => setD("promoColor", e.target.value)} style={{ ...FI(), fontSize: 11, padding: "7px 8px" }} />
                                </div>
                              </div>
                            </div>
                          )}
                        </div>

                        <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "2fr 1fr 1fr", gap: 10 }}>
                          <div>
                            <label style={lab}>Banner image <span style={{ textTransform: "none", fontWeight: 400 }}>(overrides the drawn banner)</span></label>
                            <input value={design.bannerImage} onChange={e => setD("bannerImage", e.target.value)} placeholder="https://…  only if you have artwork" style={FI()} />
                          </div>
                          <div>
                            <label style={lab}>Price suffix</label>
                            <input value={design.priceSuffix} onChange={e => setD("priceSuffix", e.target.value)} placeholder="/ LOT" style={FI()} />
                          </div>
                          <div>
                            <label style={lab}>Date line</label>
                            <input value={design.dateLine} onChange={e => setD("dateLine", e.target.value)} placeholder="today's date" style={FI()} />
                          </div>
                        </div>
                        <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "1fr 1fr", gap: 10 }}>
                          <div>
                            <label style={lab}>Trade panel heading <span style={{ textTransform: "none", fontWeight: 400 }}>(empty removes the panel)</span></label>
                            <input value={design.tradeLine} onChange={e => setD("tradeLine", e.target.value)} style={FI()} />
                          </div>
                          <div>
                            <label style={lab}>Trade panel eyebrow</label>
                            <input value={design.tradeEyebrow} onChange={e => setD("tradeEyebrow", e.target.value)} style={FI()} />
                          </div>
                          <div>
                            <label style={lab}>Trade button label</label>
                            <input value={design.tradeButton} onChange={e => setD("tradeButton", e.target.value)} style={FI()} />
                          </div>
                          <div>
                            <label style={lab}>Trade button link</label>
                            <input value={design.tradeUrl} onChange={e => setD("tradeUrl", e.target.value)} placeholder="https://…" style={FI()} />
                          </div>
                          <div>
                            <label style={lab}>Instagram link</label>
                            <input value={design.instagramUrl} onChange={e => setD("instagramUrl", e.target.value)} placeholder="https://instagram.com/…" style={FI()} />
                          </div>
                          <div>
                            <label style={lab}>Address line <span style={{ textTransform: "none", fontWeight: 400 }}>(Omnisend already prints one — leave empty)</span></label>
                            <input value={design.addressLine} onChange={e => setD("addressLine", e.target.value)} placeholder="usually blank" style={FI()} />
                          </div>
                        </div>

                        {/* Shipping terms — the closing block under the trade panel. */}
                        <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "90px 1fr", gap: 10, borderTop: `1px solid ${C.border}`, paddingTop: 12 }}>
                          <div>
                            <label style={lab}>Icon</label>
                            <input value={design.shipIcon} onChange={e => setD("shipIcon", e.target.value)} placeholder="✈️ or URL" style={FI()} />
                          </div>
                          <div>
                            <label style={lab}>Shipping heading <span style={{ textTransform: "none", fontWeight: 400 }}>(empty removes the block)</span></label>
                            <input value={design.shipTitle} onChange={e => setD("shipTitle", e.target.value)} style={FI()} />
                          </div>
                          <div style={{ gridColumn: mob() ? "auto" : "1 / -1" }}>
                            <label style={lab}>Shipping note</label>
                            <textarea value={design.shipNote} onChange={e => setD("shipNote", e.target.value)} rows={3} style={{ ...FI(), resize: "vertical", fontSize: 12 }} />
                          </div>
                        </div>
                      </div>
                    )}

                    <div>
                      <label style={lab}>Footer text <span style={{ textTransform: "none", fontWeight: 400 }}>(Omnisend adds ©, your postal address and the unsubscribe links below this)</span></label>
                      <textarea value={design.footer} onChange={e => setD("footer", e.target.value)} rows={2}
                        placeholder="Studio address, reply-to, shipping note…" style={{ ...FI(), resize: "vertical" }} />
                    </div>

                    <div style={{ fontSize: 10.5, color: C.inkFaint, lineHeight: 1.5 }}>
                      Hit Preview to see changes. Email clients ignore stylesheets, so these map to inline styles and table layout — what you preview is what sends.
                    </div>
                  </div>
                )}
              </div>

            </div>

            {err && configured !== false && <div style={{ background: C.redBg, border: `1px solid ${C.red}55`, color: C.red, borderRadius: 10, padding: "9px 12px", fontSize: 12 }}>{err}</div>}

            {previewHtml && (
              <div style={{ ...card, padding: 0, overflow: "hidden" }}>
                <iframe title="Email preview" srcDoc={previewHtml} style={{ width: "100%", height: m ? 520 : 380, border: "none", background: "#fff" }} />
              </div>
            )}

            <CampaignLanguages strings={langStrings} tr={tr} setTr={setTr} on={langOn} setOn={setLangOn} onPreview={previewLang} invalidate={invalidate} showToast={showToast} />

            {/* Draft → test → send. Each step gates the next.
                Audience sits here rather than up in the copy: who it goes to is a
                decision made at the point of sending, not while writing. */}
            <div style={{ ...card, display: "grid", gap: 10 }}>
              <div>
                <label style={lab}>Audience {segments.length === 0
                  ? <span style={{ textTransform: "none", fontWeight: 400 }}>— none loaded, will go to all subscribers</span>
                  : segIds.size === 0 && <span style={{ textTransform: "none", fontWeight: 400 }}>— none picked, will go to all subscribers</span>}</label>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {segments.map(s => {
                    const on = segIds.has(s.id);
                    return <button key={s.id} type="button" onClick={() => { setSegIds(p => { const n = new Set(p); n.has(s.id) ? n.delete(s.id) : n.add(s.id); return n; }); invalidate(); }}
                      style={{ background: on ? C.teal : C.card, color: on ? "#fff" : C.ink, border: `1px solid ${on ? C.teal : C.border}`, borderRadius: 20, padding: "5px 12px", fontSize: 11, fontWeight: 700, cursor: "pointer" }}>
                      {s.name}{s.count != null ? ` · ${s.count}` : ""}
                    </button>;
                  })}
                </div>
              </div>

              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <button onClick={doPreview} disabled={!products.length || !!busy}
                style={{ background: C.card, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 9, padding: "10px 16px", fontSize: 12.5, fontWeight: 700, cursor: products.length ? "pointer" : "not-allowed", opacity: products.length ? 1 : .5 }}>
                {busy === "preview" ? "Rendering…" : "Preview"}
              </button>
              <button onClick={doCreate} disabled={!products.length || !subject || !senderName || configured === false || !!busy}
                style={{ background: C.ink, color: "#FAF0DC", border: "none", borderRadius: 9, padding: "10px 16px", fontSize: 12.5, fontWeight: 700, cursor: "pointer", opacity: (!products.length || !subject || !senderName || configured === false) ? .4 : 1 }}>
                {busy === "create" ? "Sending to Omnisend…" : campaignId ? "In Omnisend ✓ — put it in again" : pushedId ? "Final — update it in Omnisend" : "Final — put it in Omnisend"}
              </button>
              {campaignId && <>
                <input value={testTo} onChange={e => setTestTo(e.target.value)} placeholder="you@example.com" style={{ ...FI(), width: m ? "100%" : 190 }} />
                <button onClick={doTest} disabled={!testTo || !!busy}
                  style={{ background: C.tealBg, color: C.teal, border: `1px solid ${C.teal}`, borderRadius: 9, padding: "10px 16px", fontSize: 12.5, fontWeight: 700, cursor: testTo ? "pointer" : "not-allowed", opacity: testTo ? 1 : .5 }}>
                  {busy === "test" ? "Sending…" : "Send test"}
                </button>
                <div style={{ flex: 1 }} />
                <button onClick={doSend} disabled={!testedOk || !!busy}
                  title={testedOk ? "" : "Send yourself a test first"}
                  style={{ background: testedOk ? C.red : C.card, color: testedOk ? "#fff" : C.inkFaint, border: `1px solid ${testedOk ? C.red : C.border}`, borderRadius: 9, padding: "10px 20px", fontSize: 12.5, fontWeight: 700, cursor: testedOk ? "pointer" : "not-allowed" }}>
                  {busy === "send" ? "Sending…" : "Send to list →"}
                </button>
                </>}
              </div>
            </div>
            <GmailSend payload={payloadBase} subject={subject} preheader={preheader} senderName={senderName} draftId={draftId}
              onFields={setGmailFields} langMissing={langMissing.map(l => LANGS[l].label)}
              variants={extra => Object.fromEntries(langsReady.map(l => [l, langPayload(l, extra)]))}
              testTo={testTo} setTestTo={setTestTo} showToast={showToast} ready={!!products.length && !!subject && !!senderName}
              onDone={async id => {
                await saveDraft({ status: "sent", sentAt: new Date().toISOString(), gmailSendId: id }).catch(() => {});
                try { await recordSend(id, "gmail"); } catch (e) { showToast?.(`Sent — but the listings weren't marked: ${e.message}`); }
              }} />
            <div style={{ fontSize: 11, color: C.inkFaint, lineHeight: 1.6 }}>
              Everything is saved in the ERP as you go — close it and carry on later from the Omnisend page. Nothing reaches Omnisend until "Final"; after an edit, "Final" replaces the draft there rather than adding another. Omnisend appends its own unsubscribe footer to campaigns; confirm it's present in the test email before sending. Sending is irreversible.
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
