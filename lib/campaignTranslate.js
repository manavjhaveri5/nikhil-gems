/* Translating a campaign's words for buyers in another language
   (lib/campaignLang.js). Strings in, the same strings translated out, in order.
   Metered through aiFetch like every AI call in the ERP. */
import { aiFetch } from "./ai-meter.js";
import { LANGS } from "./campaignLang.js";

const MODEL = process.env.CAMPAIGN_TRANSLATE_MODEL || "claude-sonnet-5-5";

export async function translateStrings(strings, lang) {
  const L = LANGS[lang];
  if (!L) throw new Error(`No language "${lang}"`);
  const list = (Array.isArray(strings) ? strings : []).map(s => String(s || "")).filter(Boolean).slice(0, 200);
  if (!list.length) return {};
  const prompt = `You translate a wholesale mineral and crystal company's mailing-list email into ${L.label} for buyers in ${L.label === "Japanese" ? "Japan (shop owners and collectors)" : "that country"}.

Rules:
- Keep the sender's own meaning and tone; write it as a native ${L.label} business email would say it (polite, plain, not flowery). Don't add or drop claims.
- Keep unchanged: brand and company names (Nikhil Gems, Earth Editions), people's names, prices and currency ($350, US$), numbers, sizes and units (kg, g, ct, mm, cm), URLs, email addresses, and placeholders in double square brackets like [[first_name]].
- Stone and mineral names: use the name ${L.label} buyers know (e.g. ${L.label === "Japanese" ? "ローズクォーツ, アメジスト, ロードクロサイト (インカローズ)" : "the usual trade name"}); if unsure, keep the English name.
- "/ kg" style prices: keep the number and unit, translate only words like "the lot", "per piece".
- A line made only of a code, SKU or number stays as it is.
- Keep line breaks. Keep "Label | Caption" lines with the | in place.

Return ONLY a JSON array of ${list.length} strings, the translations in the same order as the input.

Input:
${JSON.stringify(list)}`;
  // OpenAI first, like the rest of the ERP's AI; Anthropic if that isn't set or fails.
  let text = "", lastErr = "";
  const openaiKey = process.env.OPENAI_KEY || process.env.OPENAI_API_KEY;
  if (openaiKey) {
    const r = await aiFetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${openaiKey}` },
      body: JSON.stringify({ model: process.env.CAMPAIGN_TRANSLATE_OPENAI_MODEL || "gpt-4.1", max_tokens: 8000, messages: [{ role: "user", content: prompt }] }),
    }, "campaign-translate");
    const d = await r.json().catch(() => ({}));
    if (r.ok) text = d.choices?.[0]?.message?.content || ""; else lastErr = d?.error?.message || `OpenAI ${r.status}`;
  }
  if (!text && process.env.ANTHROPIC_KEY) {
    const r = await aiFetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL, max_tokens: 8000, messages: [{ role: "user", content: prompt }] }),
    }, "campaign-translate");
    const d = await r.json().catch(() => ({}));
    if (r.ok) text = (d.content || []).map(c => c.text || "").join(""); else lastErr = d?.error?.message || `Anthropic ${r.status}`;
  }
  if (!text) throw new Error(`Translation failed: ${lastErr || "no AI key is set in Vercel"}`);
  const m = text.match(/\[[\s\S]*\]/);
  let arr; try { arr = JSON.parse(m ? m[0] : "null"); } catch { arr = null; }
  if (!Array.isArray(arr) || arr.length !== list.length) throw new Error("The translation came back in the wrong shape — try again");
  return Object.fromEntries(list.map((s, i) => [s, String(arr[i] ?? "").trim() || s]));
}
