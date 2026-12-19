/* Campaigns in the buyer's own language (Sir, 19 Dec 2026).

   Who gets which language comes from where the subscriber is: the country on
   their contact, a country tag, or a .jp address. Anyone whose country has no
   language set up here gets the English email. Only Japanese is on for now;
   another language is one more entry in LANGS (then the translate step and both
   send paths pick it up).

   Shared by the ERP page (src/) and the server (api/, lib/), so it stays plain
   JavaScript with no imports. */

export const LANGS = {
  ja: {
    label: "Japanese", flag: "🇯🇵",
    countries: ["japan", "jp", "jpn", "日本", "nippon"],
    tags: ["japan", "country-jp", "lang-ja"],
    tlds: ["jp"],
    // The Omnisend tag the ERP puts on these contacts, and the segment built on it.
    omniTag: "lang-ja", segmentName: "ERP language: Japanese",
  },
};
export const LANG_CODES = Object.keys(LANGS);

const low = v => String(v || "").trim().toLowerCase();

/* "en" or a key of LANGS. A contact is { email|id, country, tags }. */
export function langOf(c = {}) {
  const country = low(c.country).replace(/[^a-z぀-鿿]+/g, " ").trim();
  const tags = (c.tags || []).map(low);
  const email = low(c.email || c.id);
  const tld = email.includes("@") ? email.split("@")[1].split(".").pop() : "";
  for (const [code, L] of Object.entries(LANGS)) {
    // "Japan/SriLanka" counts as Japan; "SLC,UT" is nothing.
    if (country && L.countries.some(k => country === k || country.split(" ").includes(k))) return code;
    if (tags.some(t => L.tags.includes(t))) return code;
    if (tld && L.tlds.includes(tld)) return code;
  }
  return "en";
}

/* The words in a campaign that are read by the buyer. Colours, links, fonts and
   numbers-only fields are left alone. */
export const TEXT_FIELDS = [
  "subject", "preheader", "heading", "intro", "ctaLabel", "footer", "dateLine", "priceSuffix",
  "tradeEyebrow", "tradeLine", "tradeButton", "shipTitle", "shipNote",
  "promoRibbon", "promoTitle", "promoSubtitle", "promoNote", "promoBadges", "addressLine",
  "note", "ask", "signoff", "why",
];
const PRODUCT_FIELDS = ["title", "meta", "price"];
const worth = s => typeof s === "string" && /[A-Za-z]{2}/.test(s);

/* Every distinct string the translation needs, in a stable order. */
export function stringsOf(payload = {}) {
  const out = new Set();
  for (const k of TEXT_FIELDS) if (worth(payload[k])) out.add(payload[k].trim());
  for (const p of payload.products || []) for (const k of PRODUCT_FIELDS) if (worth(p[k])) out.add(p[k].trim());
  return [...out];
}

/* Links into the shop go to its Japanese pages (eartheditions.co/ja). */
const SHOP_PATH = /^https:\/\/(www\.)?eartheditions\.co\/(products\/|shop\b)/;
export const localLink = (url, lang) =>
  lang === "ja" && SHOP_PATH.test(String(url || "")) ? String(url).replace(/^https:\/\/(www\.)?eartheditions\.co\//, "https://eartheditions.co/ja/") : url;

/* The payload with each string swapped for its translation (dict: English →
   translated). A string with no translation stays as it was. */
export function translatedPayload(payload = {}, dict = {}, lang = "ja") {
  const t = s => (worth(s) && dict[s.trim()]) || s;
  const out = { ...payload, lang };
  for (const k of TEXT_FIELDS) if (k in payload) out[k] = t(payload[k]);
  out.products = (payload.products || []).map(p => {
    const q = { ...p };
    for (const k of PRODUCT_FIELDS) if (k in p) q[k] = t(p[k]);
    if (q.url) q.url = localLink(q.url, lang);
    return q;
  });
  if (payload.tradeUrl) out.tradeUrl = localLink(payload.tradeUrl, lang);
  return out;
}

/* Lines that promise duties or taxes are paid: never in a Japanese email
   (the /ja store makes no DDP claims). Shown as a warning, not changed. */
export const DDP_RE = /\bDDP\b|duties?\s+(?:and\s+taxes\s+)?(?:are\s+)?(?:included|paid|covered)|taxes?\s+(?:are\s+)?(?:included|paid)|no\s+(?:import\s+)?(?:duty|duties|customs)/i;

/* The fixed words of the two email templates. */
export const UI = {
  en: { lot: "LOT", watch: "WATCH THE VIDEO", watchSmall: "Watch the video", unsub: "Unsubscribe", prefs: "Email preferences",
    receiving: brand => `You're receiving this because you subscribed to ${brand}.`, instagram: "Instagram",
    hi: "Hi [[first_name]],", alsoNew: "Also new this week:",
    ask: "If any of these are right for you, just reply to this email and I'll send more photos, a video or a price.",
    signoff: "Warm regards,\nNikhil Gems",
    why: "You're getting this because you've bought from us or asked to hear about new pieces." },
  ja: { lot: "ロット", watch: "動画を見る", watchSmall: "動画を見る", unsub: "配信停止", prefs: "メール設定",
    receiving: brand => `${brand}のメールマガジンにご登録いただいているため、このメールをお送りしています。`, instagram: "Instagram",
    hi: "[[name_sama]]", alsoNew: "今週の新着はほかにも：",
    ask: "気になるものがございましたら、このメールにご返信ください。追加の写真や動画、お見積りをお送りいたします。",
    signoff: "よろしくお願いいたします。\nNikhil Gems",
    why: "以前ご購入いただいた方、または新着情報をご希望いただいた方にお送りしています。" },
};
export const ui = lang => UI[lang] || UI.en;

/* Japanese date line for the masthead: 2026年12月19日. */
export const dateLineFor = (lang, d = new Date()) =>
  lang === "ja" ? `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日` : "";
