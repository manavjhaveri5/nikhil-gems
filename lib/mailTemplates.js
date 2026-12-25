/* Transactional emails, in the Earth Editions look. Plain HTML tables, inline
   styles and a text version: that's what survives Outlook/Hotmail and keeps
   spam filters calm (no images required to read it, one clear link). */
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export function layout({ preheader, heading, paragraphs, button, footer, logoUrl, brand = "Earth Editions" }) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;background:#f6f4f0;font-family:Helvetica,Arial,sans-serif;color:#141210">
<span style="display:none;max-height:0;overflow:hidden">${esc(preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f4f0;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #ebe7e0">
<tr><td style="padding:32px 36px 8px" align="center">${logoUrl ? `<img src="${esc(logoUrl)}" width="120" alt="${esc(brand)}" style="display:block;border:0">` : `<div style="font-weight:700;letter-spacing:4px;font-size:20px">EARTH</div><div style="letter-spacing:6px;font-size:10px;color:#5d5850">EDITIONS</div>`}</td></tr>
<tr><td style="padding:24px 36px 8px"><h1 style="margin:0 0 16px;font-family:Georgia,serif;font-weight:normal;font-size:28px;line-height:1.2">${esc(heading)}</h1>
${paragraphs.map(p => `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#3d3933">${esc(p)}</p>`).join("")}</td></tr>
${button ? `<tr><td style="padding:12px 36px 28px"><a href="${esc(button.url)}" style="display:inline-block;background:#141210;color:#ffffff;text-decoration:none;font-size:13px;letter-spacing:2px;text-transform:uppercase;padding:15px 28px">${esc(button.label)}</a>
<p style="margin:16px 0 0;font-size:12px;line-height:1.5;color:#9a948a">Or paste this link into your browser:<br><span style="word-break:break-all;color:#5d5850">${esc(button.url)}</span></p></td></tr>` : ""}
<tr><td style="padding:20px 36px 30px;border-top:1px solid #ebe7e0;font-size:12px;line-height:1.5;color:#9a948a">${esc(footer)}</td></tr>
</table></td></tr></table></body></html>`;
  const text = [heading, "", ...paragraphs, ...(button ? ["", `${button.label}: ${button.url}`] : []), "", footer].join("\n");
  return { html, text };
}

export function tradeApproved({ name, setupUrl, siteUrl, logoUrl }) {
  const first = String(name || "").split(" ")[0];
  return {
    subject: "Your Earth Editions trade account is approved",
    ...layout({
      logoUrl,
      preheader: "Set your password to see trade prices and order.",
      heading: `Welcome${first ? `, ${first}` : ""}`,
      paragraphs: [
        "Your Earth Editions trade account has been approved. Set a password to open the full catalogue with trade prices, and send us your orders straight from the site.",
        "The link below works once and stays valid for 14 days.",
      ],
      button: { label: "Set up your account", url: setupUrl },
      footer: `Earth Editions · Wholesale crystals & minerals · ${siteUrl.replace(/^https?:\/\//, "")}. You're receiving this because you applied for a trade account.`,
    }),
  };
}

export function passwordReset({ name, resetUrl, siteUrl, logoUrl }) {
  const first = String(name || "").split(" ")[0];
  return {
    subject: "Choose a new password — Earth Editions",
    ...layout({
      logoUrl,
      preheader: "A link to choose a new password.",
      heading: `Hello${first ? ` ${first}` : ""}`,
      paragraphs: ["Someone (hopefully you) asked to reset the password for your Earth Editions account. The link below works for the next two hours.", "If this wasn't you, you can ignore this email — your password stays the same."],
      button: { label: "Choose a new password", url: resetUrl },
      footer: `Earth Editions · ${siteUrl.replace(/^https?:\/\//, "")}`,
    }),
  };
}

// A checkout that opened the payment window but never paid: one email, sent by
// hand from Store → Orders → Unpaid, about the pieces that are still for sale.
// The buyer's cart lives in their own browser, so the links go to the pieces themselves.
export function checkoutFollowup({ name, number, pieces, siteUrl, logoUrl }) {
  const first = String(name || "").split(" ")[0];
  const one = pieces.length === 1;
  return {
    subject: `Your Earth Editions order ${number}`,
    ...layout({
      logoUrl,
      preheader: one ? "Your payment didn't go through, and the piece is still available." : "Your payment didn't go through, and the pieces are still available.",
      heading: `Hello${first ? ` ${first}` : ""}`,
      paragraphs: [
        `You started an order on Earth Editions (${number}) for ${one ? `the ${pieces[0].title}` : "these pieces"}, but the payment didn't go through.`,
        ...(one ? ["It's still available. If you'd still like it, you can pick up where you left off from the link below."]
          : ["They're still available. If you'd still like them, each one is here:", ...pieces.map(p => `${p.title}: ${p.url}`)]),
        "If something went wrong at the payment step, or you have a question, just reply to this email. We're happy to help, or to send you a payment link directly.",
      ],
      button: one ? { label: "View the piece", url: pieces[0].url } : { label: "Visit Earth Editions", url: siteUrl },
      footer: `Earth Editions · Natural crystals & minerals · ${siteUrl.replace(/^https?:\/\//, "")}. You're receiving this because you started an order on our site.`,
    }),
  };
}

// Sent a day after an eartheditions.co parcel is marked delivered (lib/reviewAsk.js):
// thanks, and one link to the review page on the store.
export function reviewAsk({ name, number, pieces, reviewUrl, siteUrl, logoUrl }) {
  const first = String(name || "").split(" ")[0];
  const one = pieces.length === 1;
  return {
    subject: `Thank you for your order ${number}`,
    ...layout({
      logoUrl,
      preheader: one ? `How is the ${pieces[0]} looking?` : "How do your pieces look in person?",
      heading: `Thank you${first ? `, ${first}` : ""}`,
      paragraphs: [
        `Your order ${number} has been delivered. Thank you for buying from us.`,
        one ? `We hope the ${pieces[0]} looks as good in person as it did in the photos.` : `We hope these look as good in person as they did in the photos: ${pieces.join(", ")}.`,
        "If you have a minute, would you leave us a short review? A star rating and a line or two is plenty. A photo of it at home is welcome but not needed.",
        "If anything arrived damaged or isn't what you expected, please reply to this email or WhatsApp me on +91 96192 48797 and we'll put it right.",
      ],
      button: { label: "Write a review", url: reviewUrl },
      footer: `Earth Editions · Natural crystals & minerals · ${siteUrl.replace(/^https?:\/\//, "")}. You're receiving this because you ordered from our site.`,
    }),
  };
}

// Sent from Listing Manager → Orders when an eartheditions.co order is marked shipped:
// what was sent, the carrier and tracking number, and one link to follow the parcel.
export function orderShipped({ name, number, pieces, ddp, carrier, tracking, trackingUrl, note, siteUrl, logoUrl }) {
  const first = String(name || "").split(" ")[0];
  const one = pieces.length === 1;
  return {
    subject: `Your Earth Editions order ${number} has shipped`,
    ...layout({
      logoUrl,
      preheader: tracking ? `Tracking number ${tracking}${carrier ? ` (${carrier})` : ""}.` : "Your order is on its way.",
      heading: `It's on its way${first ? `, ${first}` : ""}`,
      paragraphs: [
        `Your order ${number} has been packed and shipped from our studio in India.`,
        one ? `In the parcel: ${pieces[0]}.` : `In the parcel: ${pieces.join(", ")}.`,
        ...(tracking ? [`${carrier ? `Carrier: ${carrier}. ` : ""}Tracking number: ${tracking}. Tracking can take a day or two to show the first scan.`] : []),
        ...(ddp ? ["It ships DDP (Delivered Duty Paid): customs duties and import taxes are already paid, so there is nothing to pay when it reaches you."] : []),
        ...(note ? [String(note)] : []),
        "For any questions, please feel free to email us (just reply to this email), or WhatsApp me personally on +91 96192 48797.",
      ],
      button: trackingUrl ? { label: "Track your parcel", url: trackingUrl } : { label: "Visit Earth Editions", url: siteUrl },
      footer: `Earth Editions · Natural crystals & minerals · ${siteUrl.replace(/^https?:\/\//, "")}. You're receiving this because you ordered from our site.`,
    }),
  };
}

/* The same email for an atyahara.com order (numbers ATY-…), in Atyahara's name and the
   wording of its confirmation (earth-store lib/mailTemplates.js, atyOrderConfirmed). */
export function atyOrderShipped({ name, number, pieces, carrier, tracking, trackingUrl, note, cod = "", siteUrl, logoUrl }) {
  const first = String(name || "").split(" ")[0];
  return {
    subject: `Your Atyahara order ${number} has shipped`,
    ...layout({
      logoUrl, brand: "Atyahara",
      preheader: `Tracking number ${tracking}${carrier ? ` (${carrier})` : ""}.`,
      heading: `It's on its way${first ? `, ${first}` : ""}`,
      paragraphs: [
        `Your order ${number} has shipped.`,
        `In the parcel: ${pieces.join(", ")}.`,
        `${carrier ? `Carrier: ${carrier}. ` : ""}Tracking number: ${tracking}. Tracking can take a day or two to show the first scan.`,
        ...(cod ? [`Please keep ${cod} ready to pay the courier when it arrives.`] : []),
        ...(note ? [String(note)] : []),
        "For anything about your order, write to shop.atyahara@outlook.com.",
      ],
      button: { label: "Track your parcel", url: trackingUrl },
      footer: `Atyahara · Hand-carved natural stone · ${siteUrl.replace(/^https?:\/\//, "")}. You're receiving this because you ordered from our site.`,
    }),
  };
}
