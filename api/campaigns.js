import { requireUser } from "../lib/auth.js";
import { buildCampaignHtml } from "../lib/campaignHtml.js";
import { tagContact } from "../lib/mailList.js";

/* Campaign helpers that aren't sends (those are Gmail campaigns, api/mail.js):
   - contact_tag: tag someone on our own mailing list (mail-contacts-v1). The
     store (newsletter, account sign-ups) and the trade site call this with the
     store secret; the ERP calls it signed in.
   - preview: render a mailer's HTML for the campaign draft. */
export const config = { api: { bodyParser: { sizeLimit: "4mb" } } };

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { return res.status(400).json({ error: "Invalid JSON" }); } }
  const { action } = body || {};
  const storeCall = action === "contact_tag";
  if (!(await requireUser(req, res, { allowStoreSecret: storeCall }))) return;
  try {
    if (action === "contact_tag") {
      const r = await tagContact(body);
      return res.status(r.status).json(r.body);
    }
    if (action === "preview") return res.json({ ok: true, html: buildCampaignHtml(body) });
    return res.status(400).json({ error: `Unknown action "${action}"` });
  } catch (e) {
    console.error("campaigns", action, e);
    return res.status(500).json({ error: e.message || String(e) });
  }
}
