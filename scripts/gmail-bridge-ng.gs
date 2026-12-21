/* Nikhil Gems bank mail: sends the BOI remittance email from
   sejal.nikhilgems@gmail.com, the address the bank knows, with the BOI PDF
   attached. Send only. It reads nothing in the mailbox.

   The ERP's BOI form "Send to the bank" button calls it through /api/mail
   (action boi_send). The server only lets it mail Bank of India addresses,
   and only a PDF kept in our own Supabase storage.

   Set up once, signed in to Google as sejal.nikhilgems@gmail.com:
   1. script.google.com → New project → paste this file over Code.gs.
   2. Put the secret in SECRET below, or in Project Settings → Script
      properties as SECRET (the same value is GMAIL_NG_BRIDGE_SECRET in Vercel).
   3. Deploy → New deployment → Web app. Execute as: Me. Who has access:
      Anyone. Deploy, allow the Gmail permission, copy the web app URL
      (it goes in Vercel as GMAIL_NG_BRIDGE_URL). */

var SECRET = "";

function doPost(e) {
  var out = function (o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); };
  try {
    var b = JSON.parse(e.postData.contents || "{}");
    var secret = SECRET || PropertiesService.getScriptProperties().getProperty("SECRET");
    if (!secret || b.secret !== secret) return out({ error: "not allowed" });
    if (b.action === "ping") return out({ ok: true, from: Session.getActiveUser().getEmail() });
    if (b.action !== "send") return out({ error: "unknown action" });
    if (!b.to || !b.subject || !b.body) return out({ error: "to, subject and body are needed" });
    var opts = { name: b.name || "Nikhil Gems" };
    if (b.cc) opts.cc = b.cc;
    if (b.pdf_url) {
      var r = UrlFetchApp.fetch(b.pdf_url, { muteHttpExceptions: true });
      if (r.getResponseCode() !== 200) return out({ error: "the PDF couldn't be fetched (" + r.getResponseCode() + ")" });
      opts.attachments = [r.getBlob().setName(b.pdf_name || "BOI.pdf").setContentType("application/pdf")];
    }
    var msg = GmailApp.createDraft(b.to, b.subject, b.body, opts).send();
    return out({ ok: true, messageId: msg.getId(), threadId: msg.getThread().getId(), from: Session.getActiveUser().getEmail() });
  } catch (err) {
    return out({ error: String(err && err.message || err) });
  }
}
