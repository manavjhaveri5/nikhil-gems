import { ui, dateLineFor, LANGS, langOf } from "./campaignLang.js";

/* The HTML for a campaign mailer (the "editorial" house style and the older
   "cards" grid), built straight from ERP listings. Used by the campaign
   preview (api/campaigns.js) and by Gmail campaigns (api/mail.js). */
/* Escapes for attributes (src, href, alt): HTML-escape, then fold every
   non-ASCII character to a numeric entity, so nothing depends on the email
   client honouring <meta charset>. */
const escAttr = s => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
  // The /u flag matters: without it an emoji is two surrogate halves, and each
  // half becomes an entity that is meaningless on its own.
  .replace(/[^\x00-\x7F]/gu, c => `&#${c.codePointAt(0)};`);

/* Escapes for visible text, kept to plain ASCII wherever it can be: common
   punctuation is folded, "&" is written out, and quotes need no escaping
   outside attributes. Only what has no ASCII form (accents, emoji) is sent
   as an entity. Some mail importers mis-slice text after an entity. */
const FOLD = {
  "\u00b7": "|", "\u2022": "|", "\u2013": "-", "\u2014": "-", "\u2012": "-", "\u2212": "-",
  "\u2018": "'", "\u2019": "'", "\u2032": "'", "\u201c": '"', "\u201d": '"', "\u2033": '"',
  "\u2026": "...", "\u00a0": " ", "\u00d7": "x", "\u2122": "(TM)", "\u00ae": "(R)",
};
const esc = s => String(s ?? "")
  .replace(/[\u00b7\u2022\u2013\u2014\u2012\u2212\u2018\u2019\u2032\u201c\u201d\u2033\u2026\u00a0\u00d7\u2122\u00ae]/g, c => FOLD[c])
  .replace(/\s*&\s*/g, " and ")
  .replace(/</g, "(").replace(/>/g, ")")
  .replace(/[^\x00-\x7F]/gu, c => `&#${c.codePointAt(0)};`);

/* Filled per person at send time (lib/mailList.js personalHtml). */
const UNSUB = (color, lang) => `<a href="[[unsubscribe_link]]" style="color:${color};text-decoration:underline;">${ui(lang).unsub}</a> | <a href="[[preference_link]]" style="color:${color};text-decoration:underline;">${ui(lang).prefs}</a>`;

/* ── Email HTML ──────────────────────────────────────────────────────────────
   Table-based layout with inline styles — the only thing that renders reliably
   across Outlook and Gmail, which strip <style> blocks and ignore flex/grid.
   Every design option therefore has to resolve to table attributes and inline
   CSS rather than classes.

   Colours are validated because they land unescaped inside a style attribute. */
const HEX = /^#?[0-9a-f]{3}([0-9a-f]{3})?$/i;
const hex = (v, fallback) => {
  const s = String(v || "").trim();
  if (!HEX.test(s)) return fallback;
  return s.startsWith("#") ? s : `#${s}`;
};
// Soften a hex toward white, for panel backgrounds derived from the accent.
const tint = (h, amount = 0.9) => {
  const c = hex(h, "#9a6200").slice(1);
  const f = c.length === 3 ? c.split("").map(x => x + x).join("") : c;
  const [r, g, b] = [0, 2, 4].map(i => parseInt(f.slice(i, i + 2), 16));
  const m = v => Math.round(v + (255 - v) * amount);
  return `#${[m(r), m(g), m(b)].map(v => v.toString(16).padStart(2, "0")).join("")}`;
};

const FONTS = {
  serif: { head: "Georgia,'Times New Roman',serif", body: "Helvetica,Arial,sans-serif" },
  sans:  { head: "Helvetica,Arial,sans-serif",      body: "Helvetica,Arial,sans-serif" },
};

/* Two layouts, one shell.

   "editorial" is the house style: masthead logo, dated left-aligned headline,
   an optional full-width banner, then each piece large and single-file with its
   availability, price and its own button underneath — the shape of the
   hand-built mailers. "cards" is the older compact grid, kept because a
   short list of cheap items reads better tiled than as a long scroll. */
/* The date reads as a masthead line, so it is spelled out and shouted:
   "AUGUST 4 2026". Built from UTC to match the send, not the server's zone. */
const MONTHS = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
const todayLine = () => {
  const d = new Date();
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${d.getUTCFullYear()}`;
};

/* The in-stock banner, drawn rather than uploaded.

   It used to be a hosted graphic, which meant it only existed if someone had
   exported one — and a JPEG of type is unreadable on a phone and invisible when
   a client blocks images. Built from tables it scales, stays selectable, and
   the copy is editable per campaign. Badges arrive as "Label | Caption" lines. */
function promoBanner({ ribbon, title, subtitle, note, badges, color, font, width }) {
  const G = hex(color, "#14331f");
  const rows = String(badges || "").split("\n").map(l => l.trim()).filter(Boolean).slice(0, 3);
  const cellW = rows.length ? Math.floor(100 / rows.length) : 100;

  const badgeCells = rows.map((line, i) => {
    const [label, caption = ""] = line.split("|").map(s => s.trim());
    // Leading emoji becomes the icon; the rest is the label.
    const m = /^(\p{Extended_Pictographic}️?)\s*(.*)$/u.exec(label || "");
    const icon = m ? m[1] : "";
    const text = m ? m[2] : label;
    return `
      <td width="${cellW}%" align="center" valign="middle" style="padding:14px 6px;${i ? `border-left:1px solid #dcdcdc;` : ""}">
        ${icon ? `<div style="font-size:19px;line-height:38px;width:38px;height:38px;background:#e6e6e6;border-radius:19px;margin:0 auto 7px;">${esc(icon)}</div>` : ""}
        <div style="font-size:11.5px;font-weight:700;color:#2b2b2b;letter-spacing:.3px;text-transform:uppercase;">${esc(text)}</div>
        ${caption ? `<div style="font-size:11px;color:#6b6b6b;padding-top:2px;">${esc(caption)}</div>` : ""}
      </td>`;
  }).join("");

  return `
    <tr><td align="center" style="padding:24px 30px 0;font-family:${font};">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:${width}px;">
        ${ribbon ? `<tr><td align="center" style="padding-bottom:16px;">
          <table role="presentation" cellpadding="0" cellspacing="0" align="center"><tr>
            <td style="background:${G};padding:9px 22px;font-size:13px;font-weight:700;letter-spacing:.8px;color:#ffffff;text-transform:uppercase;">${esc(ribbon)}</td>
          </tr></table>
        </td></tr>` : ""}
        ${title ? `<tr><td align="center" style="font-family:'Arial Black','Helvetica Neue',Helvetica,Arial,sans-serif;font-size:40px;line-height:1.05;font-weight:900;color:${G};letter-spacing:-.5px;">${esc(title)}</td></tr>` : ""}
        ${subtitle ? `<tr><td align="center" style="padding-top:10px;font-size:16px;font-weight:700;letter-spacing:1px;color:${G};text-transform:uppercase;">${esc(subtitle)}</td></tr>` : ""}
        ${note ? `<tr><td style="padding:16px 0 0;"><div style="border-top:1px solid #d8d8d8;"></div></td></tr>
        <tr><td align="center" style="padding-top:14px;font-size:13.5px;color:#3a3a3a;">${esc(note)}</td></tr>` : ""}
        ${badgeCells ? `<tr><td style="padding-top:16px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;"><tr>${badgeCells}</tr></table>
        </td></tr>` : ""}
      </table>
    </td></tr>`;
}

function buildEditorialHtml({
  brand, heading, intro, products, ctaLabel, footer, accent, ink, pageBg, cardBg, font,
  showPrice, showMeta, showCta, cornerStyle, headerImage, headingSize,
  dateLine, bannerImage, priceSuffix, tradeEyebrow, tradeLine, tradeButton, tradeUrl,
  instagramUrl, addressLine,
  promoRibbon, promoTitle, promoSubtitle, promoNote, promoBadges, promoColor,
  productColumns, shipIcon, shipTitle, shipNote, logoWidth, lang = "en",
}) {
  const T = ui(lang);
  const A = hex(accent, "#9a6200");
  const INK = hex(ink, "#1a1308");
  const PAGE = hex(pageBg, "#e5e6e6");
  const CARD = hex(cardBg, "#ffffff");
  const F = FONTS[font] || FONTS.serif;
  const radius = cornerStyle === "square" ? "0" : "6px";
  const MUTED = "#767676";
  const W = 540;                       // content width inside the 600px card
  // A wordmark needs room an icon doesn't — 46px would render "EARTH EDITIONS"
  // as an unreadable smudge — so the masthead width is the caller's to set.
  const LOGO_W = Math.min(W, Math.max(24, +logoWidth || 150));
  const url = v => (/^https?:\/\//i.test(String(v || "")) ? escAttr(v) : "");

  /* Each piece is a photo with its caption centred underneath — name, what's
     left, price, and its own way in. The button repeats per product on purpose:
     in a long scroll there is no single "the" product.

     Two-up is the default. Paired cells are top-aligned rather than stretched,
     because the photos are hand shots of different crops and forcing a common
     height would letterbox them. */
  const cols = +productColumns === 1 ? 1 : 2;
  const imgW = cols === 1 ? W : 250;

  const cell = p => {
    const link = url(p.url);
    const src = url(p.image);
    const img = src
      ? `<img src="${src}" width="${imgW}" alt="${escAttr(p.title)}" style="display:block;width:100%;max-width:${imgW}px;height:auto;border:0;border-radius:${radius};">`
      : `<div style="width:100%;max-width:${imgW}px;height:${cols === 1 ? 280 : 200}px;background:${tint(A, 0.94)};border-radius:${radius};"></div>`;
    return `
      <td width="${cols === 1 ? "100%" : "50%"}" align="center" valign="top" style="padding:0 ${cols === 1 ? 0 : 8}px 30px;font-family:${F.body};">
        ${link ? `<a href="${link}" style="text-decoration:none;">${img}</a>` : img}
        ${p.isLot ? `<div style="font-size:9.5px;letter-spacing:1.5px;color:${A};padding-top:12px;">${T.lot}</div>` : ""}
        <div style="font-size:12.5px;color:${INK};padding-top:${p.isLot ? 3 : 12}px;line-height:1.5;">${esc(p.title)}</div>
        ${showMeta && p.meta ? `<div style="font-size:12px;color:${MUTED};padding-top:5px;">${esc(p.meta)}</div>` : ""}
        ${showPrice && p.price ? `<div style="font-size:12.5px;color:${INK};padding-top:5px;white-space:nowrap;">${esc(p.price)}${priceSuffix ? ` ${esc(priceSuffix)}` : ""}</div>` : ""}
        ${(showCta || p.video) && link ? `<div style="padding-top:12px;">
          <a href="${link}" style="display:inline-block;border:1px solid ${INK};color:${INK};text-decoration:none;font-size:10px;letter-spacing:.5px;padding:7px 15px;">${p.video ? T.watch : esc(ctaLabel)}</a>
        </div>` : ""}
      </td>`;
  };

  const gridFor = list => {
    if (!list.length) return "";
    const grid = [];
    for (let i = 0; i < list.length; i += cols) {
      grid.push(`<tr>${cols === 1 ? cell(list[i])
        : `${cell(list[i])}${list[i + 1] ? cell(list[i + 1]) : '<td width="50%"></td>'}`}</tr>`);
    }
    return `<tr><td style="height:30px;line-height:30px;font-size:0;">&nbsp;</td></tr>
    <tr><td style="padding:0 30px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${grid.join("")}</table></td></tr>`;
  };

  /* The in-stock banner is a divider, not a masthead: the pieces on special
     sit under it and everything else above it. When nothing is flagged the
     mailer reads as it always has — banner first, then all the products. */
  const dealItems = products.filter(p => p.deal);
  /* The banner announces the pieces beneath it, so with nothing marked as a
     deal there is nothing for it to announce and it stays off — however the
     promo fields are filled in. An uploaded banner image is separate: that one
     is the caller's own artwork and prints whenever it is set. */
  const showPromo = dealItems.length > 0 && (promoTitle || promoRibbon);
  const aboveRows = dealItems.length ? gridFor(products.filter(p => !p.deal)) : "";
  const belowRows = gridFor(dealItems.length ? dealItems : products);

  /* Shipping terms are the last thing a wholesale buyer checks, so they close
     the mailer — after the products, under the trade panel. */
  const shipPanel = (shipTitle || shipNote) ? `
    <tr><td align="center" style="padding:8px 34px 30px;font-family:${F.body};">
      ${shipIcon ? (url(shipIcon)
        ? `<img src="${url(shipIcon)}" width="34" alt="" style="display:block;margin:0 auto 14px;max-width:34px;height:auto;border:0;">`
        : `<div style="font-size:26px;line-height:1;padding-bottom:14px;">${esc(shipIcon)}</div>`) : ""}
      ${shipTitle ? `<div style="font-family:'Arial Black','Helvetica Neue',Helvetica,Arial,sans-serif;font-size:19px;font-weight:900;letter-spacing:.5px;color:${INK};text-transform:uppercase;line-height:1.3;">${esc(shipTitle)}</div>` : ""}
      ${shipNote ? `<div style="font-size:12px;line-height:1.7;color:#5a5a5a;padding-top:12px;">${esc(shipNote).replace(/\n/g, "<br>")}</div>` : ""}
    </td></tr>` : "";

  /* The standing invitation to the trade site. It is the one block that isn't
     about a single product, so it gets the inverted panel to say so. */
  const tradePanel = (tradeLine || tradeButton) ? `
    <tr><td style="padding:6px 30px 30px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${INK};">
        <tr><td align="center" style="padding:26px 20px;font-family:${F.head};">
          ${tradeEyebrow ? `<div style="font-family:${F.body};font-size:9.5px;letter-spacing:2.5px;text-transform:uppercase;color:#b6ada0;padding-bottom:8px;">${esc(tradeEyebrow)}</div>` : ""}
          ${tradeLine ? `<div style="font-size:21px;color:#ffffff;line-height:1.3;padding-bottom:16px;">${esc(tradeLine)}</div>` : ""}
          ${tradeButton && url(tradeUrl) ? `<a href="${url(tradeUrl)}" style="display:inline-block;background:${tint(A, 0.93)};color:${INK};text-decoration:none;font-family:${F.body};font-size:10.5px;letter-spacing:1.5px;text-transform:uppercase;padding:11px 22px;">${esc(tradeButton)}</a>` : ""}
        </td></tr>
      </table>
    </td></tr>` : "";

  const stamp = dateLine === false ? "" : (dateLine || dateLineFor(lang) || todayLine());

  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(heading || brand)}</title></head>
<body style="margin:0;padding:0;background:${PAGE};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${PAGE};padding:28px 12px;">
<tr><td align="center">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:100%;background:${CARD};">
    ${/* Wordmark files carry their own whitespace, so the cell adds little. */
      url(headerImage)
      ? `<tr><td align="center" style="padding:26px 30px 0;"><img src="${url(headerImage)}" alt="${escAttr(brand)}" width="${LOGO_W}" style="display:block;max-width:${LOGO_W}px;height:auto;border:0;"></td></tr>`
      : `<tr><td align="center" style="padding:32px 30px 6px;font-family:${F.body};font-size:11px;letter-spacing:2.5px;text-transform:uppercase;color:${A};font-weight:700;">${esc(brand)}</td></tr>`}
    ${stamp ? `<tr><td style="padding:${url(headerImage) ? 14 : 26}px 30px 0;font-family:${F.body};font-size:10px;letter-spacing:1.5px;text-transform:uppercase;color:${MUTED};">${esc(stamp)}</td></tr>` : ""}
    ${heading ? `<tr><td style="padding:8px 30px 0;font-family:${F.head};font-size:${Math.min(40, Math.max(16, +headingSize || 26))}px;color:${INK};line-height:1.25;">${esc(heading)}</td></tr>` : ""}
    ${intro ? `<tr><td style="padding:12px 30px 0;font-family:${F.body};font-size:12.5px;line-height:1.75;color:#5a5a5a;">${esc(intro).replace(/\n/g, "<br>")}</td></tr>` : ""}
    ${aboveRows}
    ${url(bannerImage)
      ? `<tr><td align="center" style="padding:26px 30px 0;"><img src="${url(bannerImage)}" width="${W}" alt="" style="display:block;width:100%;max-width:${W}px;height:auto;border:0;"></td></tr>`
      : showPromo
        ? promoBanner({ ribbon: promoRibbon, title: promoTitle, subtitle: promoSubtitle, note: promoNote, badges: promoBadges, color: promoColor || INK, font: F.body, width: W })
        : ""}
    ${belowRows}
    ${tradePanel}
    ${shipPanel}
    ${/* Every template carries its own unsubscribe link, via UNSUB below. */""}
    ${(url(instagramUrl) || addressLine || footer) ? `<tr><td align="center" style="padding:0 30px 30px;font-family:${F.body};font-size:11px;line-height:1.7;color:${MUTED};">
      ${url(instagramUrl) ? `<div style="padding-bottom:10px;"><a href="${url(instagramUrl)}" style="color:${A};text-decoration:none;font-size:10.5px;letter-spacing:1.5px;text-transform:uppercase;">${T.instagram}</a></div>` : ""}
      ${addressLine ? `<div>${esc(addressLine).replace(/\n/g, "<br>")}</div>` : ""}
      ${footer ? `<div style="padding-top:6px;">${esc(footer).replace(/\n/g, "<br>")}</div>` : ""}
    </td></tr>` : ""}
    <tr><td align="center" style="padding:0 30px 30px;font-family:${F.body};font-size:11px;line-height:1.7;color:${MUTED};">${UNSUB(MUTED, lang)}</td></tr>
  </table>
</td></tr></table>
</body></html>`;
}

export function buildCampaignHtml({
  brand = "Nikhil Gems", heading = "", intro = "", products = [],
  ctaLabel = "View product", footer = "",
  // Design options — all optional.
  layout = "editorial",
  columns = 2, accent = "#9a6200", ink = "#1a1308", pageBg = "#faf7f2", cardBg = "#ffffff",
  font = "serif", showPrice = true, showMeta = true, showCta = true, showDivider = false,
  cornerStyle = "rounded", headerImage = "", ctaStyle = "solid", headingSize = 27,
  // Editorial-only furniture.
  dateLine = "", bannerImage = "", priceSuffix = "",
  tradeEyebrow = "", tradeLine = "", tradeButton = "", tradeUrl = "",
  instagramUrl = "", addressLine = "",
  promoRibbon = "", promoTitle = "", promoSubtitle = "", promoNote = "", promoBadges = "", promoColor = "",
  productColumns = 2, shipIcon = "", shipTitle = "", shipNote = "", logoWidth = 150,
  lang = "en",
} = {}) {
  const T = ui(lang);
  if (layout === "editorial") {
    return buildEditorialHtml({
      brand, heading, intro, products, ctaLabel, footer, accent, ink, pageBg, cardBg, font,
      showPrice, showMeta, showCta, cornerStyle, headerImage, headingSize,
      dateLine, bannerImage, priceSuffix, tradeEyebrow, tradeLine, tradeButton, tradeUrl,
      instagramUrl, addressLine,
      promoRibbon, promoTitle, promoSubtitle, promoNote, promoBadges, promoColor,
      productColumns, shipIcon, shipTitle, shipNote, logoWidth, lang,
    });
  }
  const cols = +columns === 1 ? 1 : 2;
  const A = hex(accent, "#9a6200");
  const INK = hex(ink, "#1a1308");
  const PAGE = hex(pageBg, "#faf7f2");
  const CARD = hex(cardBg, "#ffffff");
  const F = FONTS[font] || FONTS.serif;
  const radius = cornerStyle === "square" ? "0" : "8px";
  const outerRadius = cornerStyle === "square" ? "0" : "12px";
  const imgW = cols === 1 ? 540 : 260;

  const cell = p => {
    const img = p.image
      ? `<img src="${escAttr(p.image)}" width="${imgW}" alt="${escAttr(p.title)}" style="display:block;width:100%;max-width:${imgW}px;height:auto;border:0;border-radius:${radius};">`
      : `<div style="width:100%;max-width:${imgW}px;height:${cols === 1 ? 300 : 180}px;background:${tint(A, 0.93)};border-radius:${radius};"></div>`;
    const link = p.url ? escAttr(p.url) : "";
    const wrap = inner => link ? `<a href="${link}" style="text-decoration:none;color:inherit;">${inner}</a>` : inner;
    const cta = ctaStyle === "outline"
      ? `display:inline-block;background:transparent;border:1.5px solid ${A};color:${A};`
      : ctaStyle === "link"
        ? `display:inline-block;color:${A};text-decoration:underline;`
        : `display:inline-block;background:${INK};color:${CARD};`;
    const ctaPad = ctaStyle === "link" ? "" : `padding:9px 16px;border-radius:${cornerStyle === "square" ? "0" : "6px"};`;
    return `
      <td width="${cols === 1 ? "100%" : "50%"}" valign="top" style="padding:10px;font-family:${F.body};">
        ${wrap(img)}
        <div style="font-size:${cols === 1 ? 18 : 15}px;font-weight:700;color:${INK};margin:10px 0 2px;line-height:1.3;">${wrap(esc(p.title))}</div>
        ${showMeta && p.meta ? `<div style="font-size:12px;color:#8a7f6d;margin-bottom:4px;">${esc(p.meta)}</div>` : ""}
        ${showPrice && p.price ? `<div style="font-size:14px;font-weight:700;color:${A};">${esc(p.price)}</div>` : ""}
        ${(showCta || p.video) && link ? `<div style="margin-top:8px;"><a href="${link}" style="${cta}${ctaPad}text-decoration:${ctaStyle === "link" ? "underline" : "none"};font-size:12px;font-weight:700;">${p.video ? T.watchSmall : esc(ctaLabel)}</a></div>` : ""}
      </td>`;
  };

  const rows = [];
  const divider = showDivider ? `<tr><td colspan="${cols}" style="padding:4px 10px;"><div style="border-top:1px solid ${tint(A, 0.8)};"></div></td></tr>` : "";
  for (let i = 0; i < products.length; i += cols) {
    const cells = cols === 1
      ? cell(products[i])
      : `${cell(products[i])}${products[i + 1] ? cell(products[i + 1]) : '<td width="50%"></td>'}`;
    rows.push(`<tr>${cells}</tr>`);
    if (i + cols < products.length) rows.push(divider);
  }

  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(heading || brand)}</title></head>
<body style="margin:0;padding:0;background:${PAGE};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${PAGE};padding:24px 12px;">
<tr><td align="center">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:100%;background:${CARD};border-radius:${outerRadius};overflow:hidden;">
    <tr><td style="padding:26px 24px 8px;font-family:${F.head};text-align:center;">
      ${headerImage && /^https?:\/\//i.test(headerImage)
        ? `<img src="${escAttr(headerImage)}" alt="${escAttr(brand)}" width="150" style="display:block;margin:0 auto 12px;max-width:150px;height:auto;border:0;">`
        : `<div style="font-size:13px;letter-spacing:2px;text-transform:uppercase;color:${A};font-family:${F.body};font-weight:700;">${esc(brand)}</div>`}
      ${heading ? `<div style="font-size:${Math.min(40, Math.max(16, +headingSize || 27))}px;color:${INK};margin-top:10px;line-height:1.25;">${esc(heading)}</div>` : ""}
    </td></tr>
    ${intro ? `<tr><td style="padding:6px 30px 12px;font-family:${F.body};font-size:14px;line-height:1.6;color:#4a4238;text-align:center;">${esc(intro).replace(/\n/g, "<br>")}</td></tr>` : ""}
    <tr><td style="padding:6px 14px 18px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.join("")}</table>
    </td></tr>
    <tr><td style="padding:16px 24px 26px;font-family:${F.body};font-size:11px;line-height:1.6;color:#8a7f6d;text-align:center;border-top:1px solid ${tint(A, 0.85)};">
      ${footer ? `${esc(footer).replace(/\n/g, "<br>")}<br><br>` : ""}
      ${esc(T.receiving(brand))}<br>${UNSUB("#8a7f6d", lang)}
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
}

